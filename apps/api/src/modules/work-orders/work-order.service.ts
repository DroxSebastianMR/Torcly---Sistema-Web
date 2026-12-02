import { Prisma } from '../../generated/prisma/client.js'
import { AppError } from '../../shared/errors/app-error.js'
import type { RequestContext } from '../auth/auth.types.js'
import {
  workOrdersRepository,
  type WorkOrderExecutionRecord,
  type WorkOrderRecord,
} from './work-order.repository.js'
import {
  assertHasLines,
  computeNetConsumed,
  computeWorkOrderTotals,
  roundQuantity,
} from './work-order.rules.js'
import { notificationsService } from '../notifications/notifications.service.js'
import {
  collectionStatusFromBalance,
  computeBalance,
  computePaidAmount,
} from '../payments/payment.rules.js'
import type {
  WorkOrderActivityInput,
  WorkOrderActivityResponse,
  WorkOrderBudgetInput,
  WorkOrderBillingSummary,
  WorkOrderConsumptionInput,
  WorkOrderConsumptionType,
  WorkOrderCustomerRef,
  WorkOrderDecisionInput,
  WorkOrderDeliveryInput,
  WorkOrderDetail,
  WorkOrderExecutionResponse,
  WorkOrderFinalizeInput,
  WorkOrderFilters,
  WorkOrderLineInput,
  WorkOrderLineResponse,
  WorkOrderProductLineConsumption,
  WorkOrderReturnInput,
  WorkOrderSummary,
  WorkOrderTechnicianInput,
  WorkOrderVehicleHistoryFilters,
  WorkOrderVehicleHistoryItem,
  WorkOrderVehicleRef,
  CreateDirectWorkOrderInput,
  ReceptionChecklist,
} from './work-order.types.js'

type WorkOrderActor = { id: string; name: string }

const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function normalizeActor(actor: WorkOrderActor | string): WorkOrderActor {
  return typeof actor === 'string' ? { id: actor, name: actor } : actor
}

function isUserId(value: string | null) {
  return Boolean(value && uuidPattern.test(value))
}

function toCustomerRef(
  customer: WorkOrderRecord['customer'],
): WorkOrderCustomerRef {
  const name =
    (customer.legalName ??
      [customer.firstName, customer.lastName].filter(Boolean).join(' ')) ||
    'Sin nombre'
  return {
    id: customer.id,
    documentNumber: customer.documentNumber,
    name,
  }
}

function toVehicleRef(
  vehicle: WorkOrderRecord['vehicle'],
): WorkOrderVehicleRef {
  return {
    id: vehicle.id,
    plate: vehicle.plate,
    brand: vehicle.brand,
    model: vehicle.model,
    year: vehicle.year,
  }
}

function toLineResponse(line: {
  id: string
  type: WorkOrderLineResponse['type']
  productId: string | null
  serviceId: string | null
  name: string
  code: string
  product?: { referenceCode: string | null } | null
  unitLabel: string | null
  unitPrice: unknown
  quantity: unknown
  subtotal: unknown
}): WorkOrderLineResponse {
  return {
    id: line.id,
    type: line.type,
    productId: line.productId,
    serviceId: line.serviceId,
    name: line.name,
    code: line.type === 'PRODUCT' ? line.product?.referenceCode?.trim() || 'Sin código' : line.code,
    unitLabel: line.unitLabel,
    unitPrice: Number(line.unitPrice),
    quantity: Number(line.quantity),
    subtotal: Number(line.subtotal),
  }
}

function toReceptionChecklist(value: unknown): ReceptionChecklist | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null
  }

  const checklist = value as Partial<ReceptionChecklist>
  const validFuelLevels: ReceptionChecklist['fuelLevel'][] = [
    'E',
    '1/4',
    '1/2',
    '3/4',
    'F',
  ]

  if (
    !validFuelLevels.includes(
      checklist.fuelLevel as ReceptionChecklist['fuelLevel'],
    ) ||
    typeof checklist.hasSpareTire !== 'boolean' ||
    typeof checklist.hasJackAndTools !== 'boolean' ||
    typeof checklist.hasVehicleDocuments !== 'boolean' ||
    typeof checklist.hasRadioFaceplate !== 'boolean'
  ) {
    return null
  }

  return {
    fuelLevel: checklist.fuelLevel as ReceptionChecklist['fuelLevel'],
    hasSpareTire: checklist.hasSpareTire,
    hasJackAndTools: checklist.hasJackAndTools,
    hasVehicleDocuments: checklist.hasVehicleDocuments,
    hasRadioFaceplate: checklist.hasRadioFaceplate,
    externalDamageNotes:
      typeof checklist.externalDamageNotes === 'string'
        ? checklist.externalDamageNotes
        : null,
    photos: Array.isArray(checklist.photos)
      ? checklist.photos.filter(
          (photo): photo is string => typeof photo === 'string',
        )
      : [],
  }
}

function toSummary(
  order: {
    id: string
    code: string
    appointment?: { id: string; code: string } | null
    source?: 'APPOINTMENT' | 'WALK_IN'
    currentMileage?: number | null
    fuelLevel?: string | null
    receptionNotes?: string | null
    receptionChecklist?: unknown
    customer: WorkOrderRecord['customer']
    vehicle: WorkOrderRecord['vehicle']
    status: WorkOrderSummary['status']
    technician: { id: string; fullName: string } | null
    subtotal: unknown
    total: unknown
    sale?: {
      id: string
      code: string
      total: unknown
      payments: Array<{ type: 'PAYMENT' | 'COMPENSATION'; amount: unknown }>
    } | null
    performedBy: string
    diagnosisUpdatedBy: string | null
    diagnosisUpdatedAt: Date | null
    budgetSentAt: Date | null
    approvedBy: string | null
    approvedAt: Date | null
    rejectedBy: string | null
    rejectedAt: Date | null
    decisionNotes: string | null
    executionStartedBy: string | null
    executionStartedAt: Date | null
    readyForDeliveryAt: Date | null
    deliveredBy: string | null
    deliveredAt: Date | null
    deliveryNotes: string | null
    createdAt: Date
    updatedAt: Date
    _count?: { lines: number }
    lines?: unknown[]
  },
  actorNames = new Map<string, string>(),
): WorkOrderSummary {
  const lineCount = order._count?.lines ?? order.lines?.length ?? 0
  const billing: WorkOrderBillingSummary | null = order.sale
    ? (() => {
        const paid = computePaidAmount(order.sale.payments)
        const balance = computeBalance(order.sale.total, paid)
        return {
          saleId: order.sale.id,
          saleCode: order.sale.code,
          total: Number(order.sale.total),
          paid,
          balance,
          status: collectionStatusFromBalance(paid, balance),
        }
      })()
    : null
  return {
    id: order.id,
    code: order.code,
    appointment: order.appointment
      ? { id: order.appointment.id, code: order.appointment.code }
      : null,
    source: order.source ?? 'APPOINTMENT',
    currentMileage: order.currentMileage ?? null,
    fuelLevel: order.fuelLevel ?? null,
    receptionNotes: order.receptionNotes ?? null,
    receptionChecklist: toReceptionChecklist(order.receptionChecklist),
    customer: toCustomerRef(order.customer),
    vehicle: toVehicleRef(order.vehicle),
    status: order.status,
    technicianId: order.technician?.id ?? null,
    technician: order.technician?.fullName ?? null,
    subtotal: Number(order.subtotal),
    total: Number(order.total),
    billing,
    lineCount,
    performedBy: actorNames.get(order.performedBy) ?? order.performedBy,
    diagnosisUpdatedBy: order.diagnosisUpdatedBy
      ? (actorNames.get(order.diagnosisUpdatedBy) ?? order.diagnosisUpdatedBy)
      : null,
    diagnosisUpdatedAt: order.diagnosisUpdatedAt
      ? order.diagnosisUpdatedAt.toISOString()
      : null,
    budgetSentAt: order.budgetSentAt ? order.budgetSentAt.toISOString() : null,
    approvedBy: order.approvedBy
      ? (actorNames.get(order.approvedBy) ?? order.approvedBy)
      : null,
    approvedAt: order.approvedAt ? order.approvedAt.toISOString() : null,
    rejectedBy: order.rejectedBy
      ? (actorNames.get(order.rejectedBy) ?? order.rejectedBy)
      : null,
    rejectedAt: order.rejectedAt ? order.rejectedAt.toISOString() : null,
    decisionNotes: order.decisionNotes,
    executionStartedBy: order.executionStartedBy
      ? (actorNames.get(order.executionStartedBy) ?? order.executionStartedBy)
      : null,
    executionStartedAt: order.executionStartedAt
      ? order.executionStartedAt.toISOString()
      : null,
    readyForDeliveryAt: order.readyForDeliveryAt
      ? order.readyForDeliveryAt.toISOString()
      : null,
    deliveredBy: order.deliveredBy
      ? (actorNames.get(order.deliveredBy) ?? order.deliveredBy)
      : null,
    deliveredAt: order.deliveredAt ? order.deliveredAt.toISOString() : null,
    deliveryNotes: order.deliveryNotes,
    createdAt: order.createdAt.toISOString(),
    updatedAt: order.updatedAt.toISOString(),
  }
}

function toDetail(
  order: WorkOrderRecord,
  actorNames = new Map<string, string>(),
): WorkOrderDetail {
  return {
    ...toSummary(order, actorNames),
    diagnosis: order.diagnosis,
    lines: order.lines.map(toLineResponse),
  }
}

function toActivityResponse(activity: {
  id: string
  status: WorkOrderActivityResponse['status']
  description: string
  performedBy: string
  occurredAt: Date
  completedBy: string | null
  completedAt: Date | null
  createdAt: Date
}): WorkOrderActivityResponse {
  return {
    id: activity.id,
    status: activity.status,
    description: activity.description,
    performedBy: activity.performedBy,
    occurredAt: activity.occurredAt.toISOString(),
    completedBy: activity.completedBy,
    completedAt: activity.completedAt
      ? activity.completedAt.toISOString()
      : null,
    createdAt: activity.createdAt.toISOString(),
  }
}

function toExecutionResponse(
  execution: WorkOrderExecutionRecord,
): WorkOrderExecutionResponse {
  const productLines: WorkOrderProductLineConsumption[] = execution.lines.map(
    (line) => {
      const lineConsumptions = execution.consumptions.filter(
        (consumption) => consumption.workOrderLineId === line.id,
      )
      const consumed = lineConsumptions
        .filter((consumption) => consumption.type === 'CONSUMPTION')
        .reduce((sum, consumption) => sum + Number(consumption.quantity), 0)
      const returned = lineConsumptions
        .filter((consumption) => consumption.type === 'RETURN')
        .reduce((sum, consumption) => sum + Number(consumption.quantity), 0)
      const netConsumed = computeNetConsumed(lineConsumptions)
      const budgeted = Number(line.quantity)
      return {
        lineId: line.id,
        productId: line.productId,
        name: line.name,
        code: line.product?.referenceCode?.trim() || 'Sin código',
        unitLabel: line.unitLabel,
        budgeted,
        consumed,
        returned,
        netConsumed,
        pending: roundQuantity(budgeted - netConsumed),
      }
    },
  )

  return {
    workOrderId: execution.id,
    code: execution.code,
    status: execution.status,
    startedBy: execution.executionStartedBy,
    startedAt: execution.executionStartedAt
      ? execution.executionStartedAt.toISOString()
      : null,
    readyForDeliveryAt: execution.readyForDeliveryAt
      ? execution.readyForDeliveryAt.toISOString()
      : null,
    deliveredBy: execution.deliveredBy,
    deliveredAt: execution.deliveredAt
      ? execution.deliveredAt.toISOString()
      : null,
    deliveryNotes: execution.deliveryNotes,
    activities: execution.activities.map(toActivityResponse),
    productLines,
    consumptions: execution.consumptions.map((consumption) => ({
      id: consumption.id,
      type: consumption.type,
      workOrderLineId: consumption.workOrderLineId,
      productId: consumption.productId,
      quantity: Number(consumption.quantity),
      notes: consumption.notes,
      performedBy: consumption.performedBy,
      occurredAt: consumption.occurredAt.toISOString(),
    })),
  }
}

function toVehicleHistoryItem(order: {
  id: string
  code: string
  diagnosis: string | null
  subtotal: unknown
  total: unknown
  performedBy: string
  deliveredBy: string | null
  deliveredAt: Date | null
  technician: { id: string; fullName: string } | null
  activities: Array<{
    id: string
    description: string
    status: WorkOrderActivityResponse['status']
    performedBy: string
    occurredAt: Date
  }>
  consumptions: Array<{
    type: WorkOrderConsumptionType
    quantity: unknown
    workOrderLine: {
      id: string
      productId: string | null
      name: string
      code: string
      unitLabel: string | null
    }
  }>
}): WorkOrderVehicleHistoryItem {
  const products = new Map<
    string,
    {
      lineId: string
      productId: string | null
      name: string
      code: string
      unitLabel: string | null
      quantity: number
    }
  >()
  for (const consumption of order.consumptions) {
    const line = consumption.workOrderLine
    const entry =
      products.get(line.id) ??
      ({
        lineId: line.id,
        productId: line.productId,
        name: line.name,
        code: line.code,
        unitLabel: line.unitLabel,
        quantity: 0,
      } satisfies WorkOrderVehicleHistoryItem['products'][number] & {
        quantity: number
      })
    entry.quantity +=
      consumption.type === 'CONSUMPTION'
        ? Number(consumption.quantity)
        : -Number(consumption.quantity)
    products.set(line.id, entry)
  }

  return {
    id: order.id,
    code: order.code,
    diagnosis: order.diagnosis,
    technicianId: order.technician?.id ?? null,
    technician: order.technician?.fullName ?? null,
    performedBy: order.performedBy,
    deliveredBy: order.deliveredBy,
    deliveredAt: order.deliveredAt ? order.deliveredAt.toISOString() : null,
    subtotal: Number(order.subtotal),
    total: Number(order.total),
    activities: order.activities.map((activity) => ({
      id: activity.id,
      description: activity.description,
      status: activity.status,
      performedBy: activity.performedBy,
      occurredAt: activity.occurredAt.toISOString(),
    })),
    products: [...products.values()].filter((product) => product.quantity > 0),
  }
}

async function resolveActorNames(
  orders: Array<{
    performedBy: string
    diagnosisUpdatedBy: string | null
    budgetSentBy: string | null
    approvedBy: string | null
    rejectedBy: string | null
    executionStartedBy: string | null
    deliveredBy: string | null
  }>,
): Promise<Map<string, string>> {
  const ids = [
    ...new Set(
      orders
        .flatMap((order) => [
          order.performedBy,
          order.diagnosisUpdatedBy,
          order.budgetSentBy,
          order.approvedBy,
          order.rejectedBy,
          order.executionStartedBy,
          order.deliveredBy,
        ])
        .filter(
          (value): value is string =>
            typeof value === 'string' && isUserId(value),
        ),
    ),
  ]
  if (!ids.length) return new Map<string, string>()

  const users = await workOrdersRepository.findUserDisplayNames(ids)
  return new Map(users.map((user) => [user.id, user.displayName]))
}

function mapPersistenceError(error: unknown): never {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2003') {
      throw new AppError(
        400,
        'WORK_ORDER_REFERENCE_INVALID',
        'Uno de los items seleccionados ya no está disponible.',
      )
    }

    if (error.code === 'P2002') {
      throw new AppError(
        409,
        'WORK_ORDER_DUPLICATE_CODE',
        'Ya existe una orden de taller con ese código.',
      )
    }
  }

  throw error
}

/**
 * El presupuesto representa cada producto una sola vez. El cliente puede
 * enviar una misma pieza en varias líneas (por ejemplo, al agregarla dos
 * veces desde el formulario), pero el servidor consolida la cantidad antes
 * de congelar el precio y persistir el presupuesto.
 */
function consolidateBudgetProductLines(
  lines: WorkOrderLineInput[],
): WorkOrderLineInput[] {
  const consolidated = [...lines]
  const productIndexes = new Map<string, number>()

  for (let index = 0; index < consolidated.length; index += 1) {
    const line = consolidated[index]
    if (line.type !== 'PRODUCT' || !line.productId) continue

    const existingIndex = productIndexes.get(line.productId)
    if (existingIndex === undefined) {
      productIndexes.set(line.productId, index)
      continue
    }

    const existingLine = consolidated[existingIndex]
    if (existingLine.type !== 'PRODUCT') continue

    const quantity = roundQuantity(
      (existingLine.quantity ?? 1) + (line.quantity ?? 1),
    )
    if (quantity > 999_999_999) {
      throw new AppError(
        400,
        'WORK_ORDER_INVALID_QUANTITY',
        'La cantidad consolidada de un producto es demasiado grande.',
      )
    }

    consolidated[existingIndex] = { ...existingLine, quantity }
    consolidated.splice(index, 1)
    index -= 1
  }

  return consolidated
}

function assertNoDuplicateServices(lines: WorkOrderLineInput[]) {
  const serviceIds = new Set<string>()

  for (const line of lines) {
    if (line.type !== 'SERVICE' || !line.serviceId) continue
    if (serviceIds.has(line.serviceId)) {
      throw new AppError(
        400,
        'WORK_ORDER_DUPLICATE_SERVICE',
        'Un servicio solo puede agregarse una vez al presupuesto.',
      )
    }
    serviceIds.add(line.serviceId)
  }
}

async function resolveLines(
  lines: WorkOrderLineInput[],
  organizationId: string,
): Promise<Prisma.WorkOrderLineCreateManyWorkOrderInput[]> {
  return Promise.all(
    lines.map(async (line) => {
      if (line.type === 'PRODUCT' && line.productId) {
        const product = await workOrdersRepository.findProductRef(
          line.productId,
          organizationId,
        )
        if (!product)
          throw new AppError(
            404,
            'PRODUCT_NOT_FOUND',
            'Producto no encontrado.',
          )
        if (!product.active)
          throw new AppError(
            409,
            'PRODUCT_INACTIVE',
            'El producto está inactivo.',
          )
        const unitPrice = Number(product.salePrice)
        const quantity = line.quantity ?? 1
        return {
          type: 'PRODUCT',
          productId: product.id,
          name: product.name,
          code: product.code,
          unitLabel: product.unit.symbol,
          unitPrice,
          quantity,
          subtotal: computeWorkOrderTotals([{ unitPrice, quantity }]).total,
        }
      }

      if (line.type === 'SERVICE' && line.serviceId) {
        const service = await workOrdersRepository.findServiceRef(
          line.serviceId,
          organizationId,
        )
        if (!service)
          throw new AppError(
            404,
            'SERVICE_NOT_FOUND',
            'Servicio no encontrado.',
          )
        if (!service.active)
          throw new AppError(
            409,
            'SERVICE_INACTIVE',
            'El servicio está inactivo.',
          )
        const unitPrice = Number(service.price)
        return {
          type: 'SERVICE',
          serviceId: service.id,
          name: service.name,
          code: service.code,
          unitLabel: null,
          unitPrice,
          quantity: 1,
          subtotal: unitPrice,
        }
      }

      throw new AppError(
        400,
        'WORK_ORDER_INVALID_LINE',
        'La línea del presupuesto es inválida.',
      )
    }),
  )
}

export const workOrdersService = {
  async list(filters: WorkOrderFilters, organizationId: string) {
    const result = await workOrdersRepository.list(filters, organizationId)
    const [actorNames, stats] = await Promise.all([
      resolveActorNames(result.items),
      workOrdersRepository.getStats(organizationId),
    ])
    return {
      data: result.items.map((item) => toSummary(item, actorNames)),
      pagination: {
        page: filters.page,
        pageSize: filters.pageSize,
        total: result.total,
        totalPages: Math.max(1, Math.ceil(result.total / filters.pageSize)),
      },
      summary: stats,
    }
  },

  async getById(id: string, organizationId: string) {
    const order = await workOrdersRepository.findById(id, organizationId)
    if (!order)
      throw new AppError(
        404,
        'WORK_ORDER_NOT_FOUND',
        'Orden de taller no encontrada.',
      )
    return { data: toDetail(order, await resolveActorNames([order])) }
  },

  async getCatalog(organizationId: string) {
    return { data: await workOrdersRepository.getCatalog(organizationId) }
  },

  async getTechnicians(organizationId: string) {
    return {
      data: (await workOrdersRepository.listTechnicians(organizationId)).map(
        (technician) => ({
          id: technician.id,
          displayName: technician.fullName,
        }),
      ),
    }
  },

  async createFromAppointment(
    appointmentId: string,
    actor: WorkOrderActor | string,
    context: RequestContext,
    organizationId: string,
    reception?: {
      currentMileage?: number | null
      fuelLevel?: string | null
      receptionNotes?: string | null
      receptionChecklist?: ReceptionChecklist | null
    },
  ) {
    try {
      const normalizedActor = normalizeActor(actor)
      const order =
        reception !== undefined
          ? await workOrdersRepository.createFromAppointment(
              appointmentId,
              normalizedActor,
              context,
              organizationId,
              reception,
            )
          : await workOrdersRepository.createFromAppointment(
              appointmentId,
              normalizedActor,
              context,
              organizationId,
            )
      return { data: order }
    } catch (error) {
      return mapPersistenceError(error)
    }
  },

  async createDirect(
    input: CreateDirectWorkOrderInput,
    actor: WorkOrderActor | string,
    context: RequestContext,
    organizationId: string,
  ) {
    try {
      const order = await workOrdersRepository.createDirectWorkOrder(
        input,
        normalizeActor(actor),
        context,
        organizationId,
      )
      return { data: order }
    } catch (error) {
      return mapPersistenceError(error)
    }
  },

  async getYardCapacity(organizationId: string) {
    const data = await workOrdersRepository.getYardCapacity(organizationId)
    return { data }
  },

  async updateDiagnosis(
    id: string,
    diagnosis: string,
    actor: WorkOrderActor | string,
    context: RequestContext,
    organizationId: string,
  ) {
    const order = await workOrdersRepository.updateDiagnosis(
      id,
      diagnosis,
      normalizeActor(actor),
      context,
      organizationId,
    )
    return { data: toDetail(order, await resolveActorNames([order])) }
  },

  async saveBudget(
    id: string,
    input: WorkOrderBudgetInput,
    actor: WorkOrderActor | string,
    context: RequestContext,
    organizationId: string,
  ) {
    assertHasLines(input.lines)
    assertNoDuplicateServices(input.lines)
    const lines = await resolveLines(
      consolidateBudgetProductLines(input.lines),
      organizationId,
    )
    const { subtotal, total } = computeWorkOrderTotals(lines)
    const order = await workOrdersRepository.saveBudget(
      id,
      { lines, subtotal, total },
      normalizeActor(actor),
      context,
      organizationId,
    )
    return { data: toDetail(order, await resolveActorNames([order])) }
  },

  async sendBudget(
    id: string,
    actor: WorkOrderActor | string,
    context: RequestContext,
    organizationId: string,
  ) {
    const order = await workOrdersRepository.sendBudget(
      id,
      normalizeActor(actor),
      context,
      organizationId,
    )
    return { data: toDetail(order, await resolveActorNames([order])) }
  },

  async decide(
    id: string,
    input: WorkOrderDecisionInput,
    actor: WorkOrderActor | string,
    context: RequestContext,
    organizationId: string,
  ) {
    const order = await workOrdersRepository.decide(
      id,
      input.decision,
      input.notes ?? null,
      normalizeActor(actor),
      context,
      organizationId,
    )
    return { data: toDetail(order, await resolveActorNames([order])) }
  },

  async updateTechnician(
    id: string,
    input: WorkOrderTechnicianInput,
    actor: WorkOrderActor | string,
    context: RequestContext,
    organizationId: string,
  ) {
    if (input.technicianId) {
      const technician = await workOrdersRepository.findTechnicianRef(
        input.technicianId,
        organizationId,
      )
      if (!technician)
        throw new AppError(
          404,
          'TECHNICIAN_NOT_FOUND',
          'Técnico no encontrado.',
        )
      if (!technician.active)
        throw new AppError(
          409,
          'TECHNICIAN_INACTIVE',
          'El técnico seleccionado está inactivo.',
        )
    }

    const order = await workOrdersRepository.updateTechnician(
      id,
      input.technicianId,
      normalizeActor(actor),
      context,
      organizationId,
    )
    return { data: toDetail(order, await resolveActorNames([order])) }
  },

  async startExecution(
    id: string,
    actor: WorkOrderActor | string,
    context: RequestContext,
    organizationId: string,
  ) {
    const order = await workOrdersRepository.startExecution(
      id,
      normalizeActor(actor),
      context,
      organizationId,
    )
    return { data: toDetail(order, await resolveActorNames([order])) }
  },

  async getExecution(id: string, organizationId: string) {
    const execution = await workOrdersRepository.getExecution(
      id,
      organizationId,
    )
    return { data: toExecutionResponse(execution) }
  },

  async createActivity(
    id: string,
    input: WorkOrderActivityInput,
    actor: WorkOrderActor | string,
    context: RequestContext,
    organizationId: string,
  ) {
    const activity = await workOrdersRepository.addActivity(
      id,
      {
        description: input.description,
        ...(input.occurredAt ? { occurredAt: input.occurredAt } : {}),
      },
      normalizeActor(actor),
      context,
      organizationId,
    )
    return { data: toActivityResponse(activity) }
  },

  async completeActivity(
    id: string,
    activityId: string,
    actor: WorkOrderActor | string,
    context: RequestContext,
    organizationId: string,
  ) {
    const activity = await workOrdersRepository.completeActivity(
      id,
      activityId,
      normalizeActor(actor),
      context,
      organizationId,
    )
    return { data: toActivityResponse(activity) }
  },

  async consume(
    id: string,
    input: WorkOrderConsumptionInput,
    actor: WorkOrderActor | string,
    context: RequestContext,
    organizationId: string,
  ) {
    const result = await workOrdersRepository.consume(
      id,
      input,
      normalizeActor(actor),
      context,
      organizationId,
    )
    return {
      data: {
        order: toDetail(result.order, await resolveActorNames([result.order])),
        registrations: result.registrations,
      },
    }
  },

  async returnProducts(
    id: string,
    input: WorkOrderReturnInput,
    actor: WorkOrderActor | string,
    context: RequestContext,
    organizationId: string,
  ) {
    const result = await workOrdersRepository.returnProducts(
      id,
      input,
      normalizeActor(actor),
      context,
      organizationId,
    )
    return {
      data: {
        order: toDetail(result.order, await resolveActorNames([result.order])),
        registrations: result.registrations,
      },
    }
  },

  async finalize(
    id: string,
    input: WorkOrderFinalizeInput,
    actor: WorkOrderActor | string,
    context: RequestContext,
    organizationId: string,
  ) {
    const order = await workOrdersRepository.finalize(
      id,
      input,
      normalizeActor(actor),
      context,
      organizationId,
    )
    await notificationsService.notifyUsersSafely({
      organizationId,
      permission: 'workshop:read',
      type: 'WORK_ORDER_READY',
      preferenceKey: 'workOrderReady',
      title: 'Orden lista para entrega',
      message: `La orden de trabajo ${order.code} está lista para entrega.`,
      link: '/ordenes-taller',
    })
    return { data: toDetail(order, await resolveActorNames([order])) }
  },

  async deliver(
    id: string,
    input: WorkOrderDeliveryInput,
    actor: WorkOrderActor | string,
    context: RequestContext,
    organizationId: string,
  ) {
    const order = await workOrdersRepository.deliver(
      id,
      input.notes ?? null,
      normalizeActor(actor),
      context,
      organizationId,
    )
    return { data: toDetail(order, await resolveActorNames([order])) }
  },

  async getVehicleHistory(
    vehicleId: string,
    filters: WorkOrderVehicleHistoryFilters,
    organizationId: string,
  ) {
    const result = await workOrdersRepository.listVehicleHistory(
      vehicleId,
      filters,
      organizationId,
    )
    return {
      data: result.items.map(toVehicleHistoryItem),
      pagination: {
        page: filters.page,
        pageSize: filters.pageSize,
        total: result.total,
        totalPages: Math.max(1, Math.ceil(result.total / filters.pageSize)),
      },
    }
  },
}
