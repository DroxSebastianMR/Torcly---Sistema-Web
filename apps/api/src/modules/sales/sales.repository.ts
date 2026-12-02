import { randomUUID } from 'node:crypto'
import type { AuditEventType, Prisma } from '../../generated/prisma/client.js'
import { databaseService } from '../../infrastructure/database/prisma.service.js'
import { AppError } from '../../shared/errors/app-error.js'
import type { RequestContext } from '../auth/auth.types.js'
import {
  cashSessionsRepository,
  lockCashSession,
} from '../cash-sessions/cash-session.repository.js'
import type { SaleConfirmAndPayInput, SaleFilters } from './sales.types.js'
import {
  assertCanRegisterMovement,
  computeStock,
} from '../inventory/inventory.rules.js'
import type { MovementType } from '../inventory/inventory.types.js'
import { aggregateProductQuantities, assertHasLines } from './sales.rules.js'

const saleSummarySelect = {
  id: true,
  code: true,
  customerId: true,
  status: true,
  subtotal: true,
  total: true,
  performedBy: true,
  confirmedBy: true,
  confirmedAt: true,
  cancelledBy: true,
  cancelledAt: true,
  cancellationReason: true,
  createdAt: true,
  updatedAt: true,
  customer: {
    select: {
      id: true,
      documentNumber: true,
      firstName: true,
      lastName: true,
      legalName: true,
    },
  },
  _count: { select: { lines: true } },
} satisfies Prisma.SaleSelect

const saleDetailInclude = {
  customer: {
    select: {
      id: true,
      documentNumber: true,
      firstName: true,
      lastName: true,
      legalName: true,
    },
  },
  lines: { orderBy: { createdAt: 'asc' }, include: { product: { select: { referenceCode: true } } } },
} satisfies Prisma.SaleInclude

function buildSaleWhere(
  filters: Pick<SaleFilters, 'search' | 'status'>,
  organizationId: string,
): Prisma.SaleWhereInput {
  const search = filters.search?.trim()
  const isExactSaleCode = Boolean(search && /^VENTA-\d{6,}$/i.test(search))
  return {
    organizationId,
    ...(filters.status === 'all' ? {} : { status: filters.status }),
    ...(isExactSaleCode
      ? { code: search!.toUpperCase() }
      : search
        ? {
            OR: [
              { code: { contains: search, mode: 'insensitive' } },
              {
                customer: {
                  OR: [
                    { firstName: { contains: search, mode: 'insensitive' } },
                    { lastName: { contains: search, mode: 'insensitive' } },
                    { legalName: { contains: search, mode: 'insensitive' } },
                    {
                      documentNumber: { contains: search, mode: 'insensitive' },
                    },
                  ],
                },
              },
            ],
          }
        : {}),
  }
}

function auditData(
  event: AuditEventType,
  actorId: string,
  identifier: string,
  context: RequestContext,
  metadata?: Prisma.InputJsonValue,
) {
  return {
    event,
    userId: actorId,
    organizationId: context.organizationId,
    identifier,
    requestId: context.requestId,
    ipAddress: context.ipAddress,
    metadata,
  }
}

async function lockSale(transaction: Prisma.TransactionClient, saleId: string) {
  await transaction.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`torcly:sale:${saleId}`}))`
}

async function nextPaymentCode(
  transaction: Prisma.TransactionClient,
  prefix: 'PAGO' | 'COMP',
): Promise<string> {
  const rows = await transaction.$queryRaw<
    Array<{ seq: number | string }>
  >`SELECT nextval('"payments_code_seq"') AS seq`
  return `${prefix}-${String(Number(rows[0].seq)).padStart(6, '0')}`
}

async function confirmSaleWithinTransaction(
  transaction: Prisma.TransactionClient,
  id: string,
  organizationId: string,
  actor: { id: string; name: string },
  context: RequestContext,
): Promise<SaleDetailRecord> {
  await lockSale(transaction, id)

  const sale = await transaction.sale.findFirst({
    where: { id, organizationId },
    include: saleDetailInclude,
  })
  if (!sale) throw new AppError(404, 'SALE_NOT_FOUND', 'Venta no encontrada.')
  if (sale.status === 'CONFIRMED') return sale as SaleDetailRecord
  if (sale.status === 'CANCELLED') {
    throw new AppError(
      409,
      'SALE_CANCELLED',
      'No se puede confirmar una venta anulada.',
    )
  }

  assertHasLines(sale.lines)
  const aggregates = aggregateProductQuantities(sale.lines)
  for (const [productId, quantity] of aggregates) {
    const product = await transaction.product.findFirst({
      where: { id: productId, organizationId },
      select: { id: true, code: true, name: true, active: true },
    })
    if (!product) {
      throw new AppError(
        409,
        'PRODUCT_NOT_FOUND',
        'Uno de los productos de la venta ya no existe.',
      )
    }
    if (!product.active) {
      throw new AppError(
        409,
        'PRODUCT_INACTIVE',
        'Un producto de la venta está inactivo.',
      )
    }

    await transaction.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`torcly:inventory:${productId}`}))`
    const confirmed = await transaction.inventoryMovement.groupBy({
      by: ['type'],
      where: { organizationId, productId, status: 'CONFIRMED' },
      _sum: { quantity: true },
    })
    const stockMovements = confirmed.map((movement) => ({
      type: movement.type,
      quantity: movement._sum.quantity ?? 0,
    }))
    const currentStock = computeStock(stockMovements)
    const hasInitialMovement = confirmed.some(
      (movement) => movement.type === 'INITIAL',
    )
    assertCanRegisterMovement({
      type: 'EXIT',
      quantity,
      currentStock,
      hasInitialMovement,
    })

    const movement = await transaction.inventoryMovement.create({
      data: {
        organizationId,
        productId,
        type: 'EXIT',
        status: 'CONFIRMED',
        quantity,
        idempotencyKey: `sale-exit:${id}:${productId}`,
        notes: `Venta ${sale.code}`,
        performedBy: actor.name,
        occurredAt: new Date(),
        referenceType: 'sale',
        referenceId: id,
      },
      select: { id: true },
    })
    const stockAfter = computeStock([
      ...stockMovements,
      { type: 'EXIT', quantity },
    ])
    await transaction.auditLog.create({
      data: auditData(
        'INVENTORY_EXIT_REGISTERED',
        actor.id,
        product.code,
        context,
        {
          productId,
          movementId: movement.id,
          type: 'EXIT',
          quantity,
          stockAfter,
          saleId: id,
          saleCode: sale.code,
        },
      ),
    })
  }

  const updated = await transaction.sale.update({
    where: { id },
    data: {
      status: 'CONFIRMED',
      confirmedBy: actor.name,
      confirmedAt: new Date(),
    },
    include: saleDetailInclude,
  })
  await transaction.auditLog.create({
    data: auditData('SALE_CONFIRMED', actor.id, updated.code, context, {
      saleId: updated.id,
      code: updated.code,
      lineCount: updated.lines.length,
      subtotal: Number(updated.subtotal),
      total: Number(updated.total),
    }),
  })
  return updated
}

export type SaleDetailRecord = Prisma.SaleGetPayload<{
  include: typeof saleDetailInclude
}>

export const salesRepository = {
  async list(filters: SaleFilters, organizationId: string) {
    const where = buildSaleWhere(filters, organizationId)
    const [items, total] = await Promise.all([
      databaseService.client.sale.findMany({
        select: saleSummarySelect,
        where,
        orderBy: { createdAt: 'desc' },
        skip: (filters.page - 1) * filters.pageSize,
        take: filters.pageSize,
      }),
      databaseService.client.sale.count({ where }),
    ])
    return { items, total }
  },

  findById(
    id: string,
    organizationId: string,
  ): Promise<SaleDetailRecord | null> {
    return databaseService.client.sale.findFirst({
      where: { id, organizationId },
      include: saleDetailInclude,
    })
  },

  findCustomerRef(id: string, organizationId: string) {
    return databaseService.client.customer.findFirst({
      where: { id, organizationId },
      select: {
        id: true,
        documentNumber: true,
        firstName: true,
        lastName: true,
        legalName: true,
      },
    })
  },

  findProductRef(id: string, organizationId: string) {
    return databaseService.client.product.findFirst({
      where: { id, organizationId },
      select: {
        id: true,
        code: true,
        name: true,
        active: true,
        salePrice: true,
        unit: { select: { name: true, symbol: true } },
      },
    })
  },

  findServiceRef(id: string, organizationId: string) {
    return databaseService.client.service.findFirst({
      where: { id, organizationId },
      select: {
        id: true,
        code: true,
        name: true,
        active: true,
        price: true,
      },
    })
  },

  findUserDisplayNames(ids: string[]) {
    return databaseService.client.user.findMany({
      where: { id: { in: ids } },
      select: { id: true, displayName: true },
    })
  },

  async create(
    input: {
      customerId: string | null
      subtotal: number
      total: number
      lines: Prisma.SaleLineCreateManySaleInput[]
      confirm?: boolean
    },
    actor: { id: string; name: string },
    context: RequestContext,
    organizationId: string,
  ): Promise<SaleDetailRecord> {
    return databaseService.transaction(async (transaction) => {
      const rows = await transaction.$queryRaw<
        Array<{ seq: number | string }>
      >`SELECT nextval('"sales_code_seq"') AS seq`
      const code = `VENTA-${String(Number(rows[0].seq)).padStart(6, '0')}`

      const sale = await transaction.sale.create({
        data: {
          organizationId,
          code,
          customerId: input.customerId,
          status: 'DRAFT',
          subtotal: input.subtotal,
          total: input.total,
          performedBy: actor.name,
          lines: { create: input.lines },
        },
        include: saleDetailInclude,
      })

      await transaction.auditLog.create({
        data: auditData('SALE_CREATED', actor.id, sale.code, context, {
          saleId: sale.id,
          code: sale.code,
          lineCount: sale.lines.length,
          subtotal: Number(sale.subtotal),
          total: Number(sale.total),
        }),
      })

      return input.confirm
        ? confirmSaleWithinTransaction(
            transaction,
            sale.id,
            organizationId,
            actor,
            context,
          )
        : sale
    })
  },

  async update(
    id: string,
    input: {
      customerId: string | null
      subtotal: number
      total: number
      lines: Prisma.SaleLineCreateManySaleInput[]
    },
    organizationId: string,
  ): Promise<SaleDetailRecord> {
    return databaseService.transaction(async (transaction) => {
      await lockSale(transaction, id)
      const existing = await transaction.sale.findFirst({
        where: { id, organizationId },
        select: { id: true, status: true },
      })
      if (!existing)
        throw new AppError(404, 'SALE_NOT_FOUND', 'Venta no encontrada.')
      if (existing.status !== 'DRAFT')
        throw new AppError(
          409,
          'SALE_READONLY',
          'Solo se pueden editar ventas en borrador.',
        )

      await transaction.saleLine.deleteMany({ where: { saleId: id } })
      await transaction.saleLine.createMany({
        data: input.lines.map((line) => ({ ...line, saleId: id })),
      })
      await transaction.sale.update({
        where: { id },
        data: {
          customerId: input.customerId,
          subtotal: input.subtotal,
          total: input.total,
        },
      })

      const sale = await transaction.sale.findFirst({
        where: { id, organizationId },
        include: saleDetailInclude,
      })
      return sale as SaleDetailRecord
    })
  },

  async confirm(
    id: string,
    actor: { id: string; name: string },
    context: RequestContext,
    organizationId: string,
  ): Promise<SaleDetailRecord> {
    return databaseService.transaction(async (transaction) => {
      await lockSale(transaction, id)

      const sale = await transaction.sale.findFirst({
        where: { id, organizationId },
        include: {
          customer: {
            select: {
              id: true,
              documentNumber: true,
              firstName: true,
              lastName: true,
              legalName: true,
            },
          },
          lines: {
            select: {
              id: true,
              type: true,
              productId: true,
              serviceId: true,
              name: true,
              code: true,
              unitLabel: true,
              unitPrice: true,
              quantity: true,
              subtotal: true,
              createdAt: true,
            },
            orderBy: { createdAt: 'asc' },
          },
        },
      })
      if (!sale)
        throw new AppError(404, 'SALE_NOT_FOUND', 'Venta no encontrada.')
      if (sale.status === 'CONFIRMED') return sale as SaleDetailRecord
      if (sale.status === 'CANCELLED') {
        throw new AppError(
          409,
          'SALE_CANCELLED',
          'No se puede confirmar una venta anulada.',
        )
      }

      assertHasLines(sale.lines)

      const aggregates = aggregateProductQuantities(sale.lines)
      for (const [productId, quantity] of aggregates) {
        const product = await transaction.product.findFirst({
          where: { id: productId, organizationId },
          select: { id: true, code: true, name: true, active: true },
        })
        if (!product)
          throw new AppError(
            409,
            'PRODUCT_NOT_FOUND',
            'Uno de los productos de la venta ya no existe.',
          )
        if (!product.active)
          throw new AppError(
            409,
            'PRODUCT_INACTIVE',
            'Un producto de la venta está inactivo.',
          )

        await transaction.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`torcly:inventory:${productId}`}))`

        const confirmed = await transaction.inventoryMovement.groupBy({
          by: ['type'],
          where: { organizationId, productId, status: 'CONFIRMED' },
          _sum: { quantity: true },
        })
        const stockMovements = confirmed.map((movement) => ({
          type: movement.type,
          quantity: movement._sum.quantity ?? 0,
        }))
        const currentStock = computeStock(stockMovements)
        const hasInitialMovement = confirmed.some(
          (movement) => movement.type === 'INITIAL',
        )
        assertCanRegisterMovement({
          type: 'EXIT',
          quantity,
          currentStock,
          hasInitialMovement,
        })

        const movement = await transaction.inventoryMovement.create({
          data: {
            organizationId,
            productId,
            type: 'EXIT',
            status: 'CONFIRMED',
            quantity,
            idempotencyKey: `sale-exit:${id}:${productId}`,
            notes: `Venta ${sale.code}`,
            performedBy: actor.name,
            occurredAt: new Date(),
            referenceType: 'sale',
            referenceId: id,
          },
          select: { id: true, productId: true, type: true, quantity: true },
        })

        const stockAfter = computeStock([
          ...stockMovements,
          { type: 'EXIT', quantity: Number(movement.quantity) },
        ])

        await transaction.auditLog.create({
          data: auditData(
            'INVENTORY_EXIT_REGISTERED',
            actor.id,
            product.code,
            context,
            {
              productId,
              movementId: movement.id,
              type: 'EXIT',
              quantity: Number(movement.quantity),
              stockAfter,
              saleId: id,
              saleCode: sale.code,
            },
          ),
        })
      }

      const updated = await transaction.sale.update({
        where: { id },
        data: {
          status: 'CONFIRMED',
          confirmedBy: actor.name,
          confirmedAt: new Date(),
        },
        include: saleDetailInclude,
      })

      await transaction.auditLog.create({
        data: auditData('SALE_CONFIRMED', actor.id, updated.code, context, {
          saleId: updated.id,
          code: updated.code,
          lineCount: updated.lines.length,
          subtotal: Number(updated.subtotal),
          total: Number(updated.total),
        }),
      })

      return updated
    })
  },

  async confirmAndPay(
    id: string,
    paymentInput: SaleConfirmAndPayInput,
    actor: { id: string; name: string },
    context: RequestContext,
    organizationId: string,
  ): Promise<
    SaleDetailRecord & {
      payments: Array<{
        id: string
        code: string
        amount: number
        method: string
      }>
    }
  > {
    return databaseService.transaction(async (transaction) => {
      await lockCashSession(transaction, organizationId)
      const confirmedSale = await confirmSaleWithinTransaction(
        transaction,
        id,
        organizationId,
        actor,
        context,
      )

      const cashSession = await cashSessionsRepository.requireOpenSession(
        transaction,
        organizationId,
      )

      const totalSale = Number(confirmedSale.total)
      if (paymentInput.amountPaid > totalSale) {
        throw new AppError(
          400,
          'PAYMENT_AMOUNT_EXCEEDS_TOTAL',
          `El monto cobrado (S/ ${paymentInput.amountPaid}) no puede superar el total de la venta (S/ ${totalSale}).`,
        )
      }

      const createdPayments: Array<{
        id: string
        code: string
        amount: number
        method: string
      }> = []

      if (
        paymentInput.paymentMethod === 'MIXED' &&
        paymentInput.splitPayments?.length
      ) {
        for (const split of paymentInput.splitPayments) {
          const code = await nextPaymentCode(transaction, 'PAGO')
          const idempotencyKey = `sale-pay:${id}:${randomUUID()}`
          const payment = await transaction.payment.create({
            data: {
              organizationId,
              code,
              saleId: id,
              customerId: confirmedSale.customerId,
              cashSessionId: cashSession.id,
              type: 'PAYMENT',
              amount: split.amount,
              method: split.method,
              idempotencyKey,
              notes: paymentInput.notes?.trim() || 'Pago mixto en mostrador',
              performedBy: actor.name,
              occurredAt: new Date(),
            },
            select: { id: true, code: true, amount: true, method: true },
          })
          createdPayments.push({
            id: payment.id,
            code: payment.code,
            amount: Number(payment.amount),
            method: payment.method,
          })
          await transaction.auditLog.create({
            data: auditData(
              'PAYMENT_REGISTERED',
              actor.id,
              confirmedSale.code,
              context,
              {
                saleId: id,
                code: confirmedSale.code,
                paymentId: payment.id,
                paymentCode: code,
                amount: split.amount,
                method: split.method,
              },
            ),
          })
        }
      } else {
        const method =
          paymentInput.paymentMethod === 'MIXED'
            ? 'CASH'
            : paymentInput.paymentMethod
        const code = await nextPaymentCode(transaction, 'PAGO')
        const idempotencyKey = `sale-pay:${id}:${randomUUID()}`
        const notes =
          paymentInput.notes?.trim() ||
          (paymentInput.cashReceived
            ? `Efectivo recibido: S/ ${paymentInput.cashReceived.toFixed(2)}${
                paymentInput.cashChange
                  ? ` · Vuelto: S/ ${paymentInput.cashChange.toFixed(2)}`
                  : ''
              }`
            : 'Pago inmediato en mostrador')

        const payment = await transaction.payment.create({
          data: {
            organizationId,
            code,
            saleId: id,
            customerId: confirmedSale.customerId,
            cashSessionId: cashSession.id,
            type: 'PAYMENT',
            amount: paymentInput.amountPaid,
            method,
            idempotencyKey,
            notes,
            performedBy: actor.name,
            occurredAt: new Date(),
          },
          select: { id: true, code: true, amount: true, method: true },
        })
        createdPayments.push({
          id: payment.id,
          code: payment.code,
          amount: Number(payment.amount),
          method: payment.method,
        })
        await transaction.auditLog.create({
          data: auditData(
            'PAYMENT_REGISTERED',
            actor.id,
            confirmedSale.code,
            context,
            {
              saleId: id,
              code: confirmedSale.code,
              paymentId: payment.id,
              paymentCode: code,
              amount: paymentInput.amountPaid,
              method,
            },
          ),
        })
      }

      return {
        ...confirmedSale,
        payments: createdPayments,
      }
    })
  },

  async cancel(
    id: string,
    reason: string,
    actor: { id: string; name: string },
    context: RequestContext,
    organizationId: string,
  ): Promise<SaleDetailRecord> {
    return databaseService.transaction(async (transaction) => {
      await lockSale(transaction, id)
      const sale = await transaction.sale.findFirst({
        where: { id, organizationId },
        include: saleDetailInclude,
      })
      if (!sale)
        throw new AppError(404, 'SALE_NOT_FOUND', 'Venta no encontrada.')
      if (sale.status === 'CANCELLED') return sale as SaleDetailRecord

      const payments = await transaction.payment.findMany({
        where: { saleId: id, organizationId },
        select: { type: true, amount: true },
      })
      const netPaid = payments.reduce(
        (sum, payment) =>
          sum +
          (payment.type === 'PAYMENT'
            ? Number(payment.amount)
            : -Number(payment.amount)),
        0,
      )
      if (netPaid > 0.000_001) {
        throw new AppError(
          409,
          'SALE_PAYMENT_REQUIRES_COMPENSATION',
          'Compensa los cobros de esta venta antes de anularla.',
        )
      }

      if (sale.status === 'CONFIRMED') {
        const aggregates = aggregateProductQuantities(sale.lines)
        for (const [productId, quantity] of aggregates) {
          await transaction.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`torcly:inventory:${productId}`}))`
          const product = await transaction.product.findFirst({
            where: { id: productId, organizationId },
            select: { code: true },
          })
          if (!product) continue

          const movement = await transaction.inventoryMovement.create({
            data: {
              organizationId,
              productId,
              type: 'ADJUSTMENT_IN',
              status: 'CONFIRMED',
              quantity,
              idempotencyKey: `sale-cancel-return:${id}:${productId}`,
              notes: `Anulación de venta ${sale.code}: ${reason}`,
              performedBy: actor.name,
              occurredAt: new Date(),
              referenceType: 'sale-cancellation',
              referenceId: id,
            },
            select: { id: true },
          })
          await transaction.auditLog.create({
            data: auditData(
              'INVENTORY_ADJUSTMENT_REGISTERED',
              actor.id,
              product.code,
              context,
              {
                productId,
                movementId: movement.id,
                type: 'ADJUSTMENT_IN',
                quantity,
                saleId: id,
                saleCode: sale.code,
                reason,
              },
            ),
          })
        }
      }

      const updated = await transaction.sale.update({
        where: { id },
        data: {
          status: 'CANCELLED',
          cancelledBy: actor.name,
          cancelledAt: new Date(),
          cancellationReason: reason,
        },
        include: saleDetailInclude,
      })
      await transaction.auditLog.create({
        data: auditData('SALE_CANCELLED', actor.id, updated.code, context, {
          saleId: updated.id,
          code: updated.code,
          priorStatus: sale.status,
          reason,
          restoredProductLines:
            sale.status === 'CONFIRMED'
              ? aggregateProductQuantities(sale.lines).size
              : 0,
        }),
      })
      return updated
    })
  },

  async getCatalog(organizationId: string) {
    return databaseService.transaction(async (transaction) => {
      const products = await transaction.product.findMany({
        where: { organizationId, active: true },
        select: {
          id: true,
          code: true,
          referenceCode: true,
          name: true,
          active: true,
          salePrice: true,
          minimumStock: true,
          unit: { select: { name: true, symbol: true } },
        },
        orderBy: { name: 'asc' },
      })

      let stockByProduct = new Map<string, number>()
      if (products.length) {
        const movements = await transaction.inventoryMovement.groupBy({
          by: ['productId', 'type'],
          where: {
            organizationId,
            productId: { in: products.map((product) => product.id) },
            status: 'CONFIRMED',
          },
          _sum: { quantity: true },
        })
        const grouped = new Map<
          string,
          Array<{ type: MovementType; quantity: unknown }>
        >()
        for (const movement of movements) {
          const list = grouped.get(movement.productId) ?? []
          list.push({
            type: movement.type,
            quantity: movement._sum.quantity ?? 0,
          })
          grouped.set(movement.productId, list)
        }
        stockByProduct = new Map(
          [...grouped.entries()].map(([productId, list]) => [
            productId,
            computeStock(list),
          ]),
        )
      }

      const services = await transaction.service.findMany({
        where: { organizationId, active: true },
        select: { id: true, code: true, name: true, price: true },
        orderBy: { name: 'asc' },
      })

      return {
        products: products.map((product) => {
          const stock = stockByProduct.get(product.id) ?? 0
          const minimumStock = Number(product.minimumStock)
          return {
            productId: product.id,
            code: product.code,
            referenceCode: product.referenceCode,
            name: product.name,
            unit: product.unit,
            active: product.active,
            salePrice: Number(product.salePrice),
            stock,
            lowStock: product.active && stock <= minimumStock,
          }
        }),
        services: services.map((service) => ({
          id: service.id,
          code: service.code,
          name: service.name,
          price: Number(service.price),
        })),
      }
    })
  },
}
