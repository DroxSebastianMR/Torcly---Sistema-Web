import { Prisma } from '../../generated/prisma/client.js'
import { databaseService } from '../../infrastructure/database/prisma.service.js'
import { AppError } from '../../shared/errors/app-error.js'
import type { RequestContext } from '../auth/auth.types.js'
import { resolveAdjustmentType } from './inventory.rules.js'
import { notificationsService } from '../notifications/notifications.service.js'
import {
  inventoryRepository,
  type InventoryMovementRecord,
} from './inventory.repository.js'
import type {
  ExistenceFilters,
  InventoryMovementFilters,
  InventoryMovementResponse,
  MovementInput,
  MovementType,
} from './inventory.types.js'

const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function isUserId(value: string) {
  return uuidPattern.test(value)
}

function toResponse(
  movement: InventoryMovementRecord,
  actorNames = new Map<string, string>(),
): InventoryMovementResponse {
  return {
    id: movement.id,
    productId: movement.productId,
    product: movement.product,
    type: movement.type,
    quantity: Number(movement.quantity),
    notes: movement.notes,
    performedBy: actorNames.get(movement.performedBy) ?? movement.performedBy,
    occurredAt: movement.occurredAt.toISOString(),
    referenceType: movement.referenceType,
    referenceId: movement.referenceId,
  }
}

async function resolveActorNames(movements: InventoryMovementRecord[]) {
  const ids = [
    ...new Set(
      movements
        .map((movement) => movement.performedBy)
        .filter((performedBy) => isUserId(performedBy)),
    ),
  ]
  if (!ids.length) return new Map<string, string>()

  const users = await inventoryRepository.findUserDisplayNames(ids)
  return new Map(users.map((user) => [user.id, user.displayName]))
}

function paginate(total: number, page: number, pageSize: number) {
  return {
    page,
    pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
  }
}

async function handleMovementPersistenceError(
  error: unknown,
  idempotencyKey: string,
  organizationId: string,
): Promise<InventoryMovementRecord> {
  if (error instanceof AppError) throw error

  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2003') {
      throw new AppError(
        400,
        'PRODUCT_REFERENCE_INVALID',
        'El producto seleccionado no está disponible.',
      )
    }

    if (error.code === 'P2025') {
      throw new AppError(404, 'PRODUCT_NOT_FOUND', 'Producto no encontrado.')
    }

    if (error.code === 'P2002') {
      const existing = await inventoryRepository.findByKey(
        idempotencyKey,
        organizationId,
      )
      if (existing) return existing
      throw new AppError(
        409,
        'INVENTORY_MOVEMENT_REJECTED',
        'La operación fue rechazada por un conflicto de duplicidad.',
      )
    }
  }

  throw error
}

export const inventoryService = {
  async listExistence(filters: ExistenceFilters, organizationId: string) {
    const result = await inventoryRepository.listExistence(
      filters,
      organizationId,
    )
    return {
      data: result.items,
      pagination: paginate(result.total, filters.page, filters.pageSize),
    }
  },

  async listMovements(
    filters: InventoryMovementFilters,
    organizationId: string,
  ) {
    const result = await inventoryRepository.listMovements(
      filters,
      organizationId,
    )
    const actorNames = await resolveActorNames(result.items)
    return {
      data: result.items.map((movement) => toResponse(movement, actorNames)),
      pagination: paginate(result.total, filters.page, filters.pageSize),
    }
  },

  async registerInitial(
    input: MovementInput,
    actor: { id: string; name: string },
    context: RequestContext,
    organizationId: string,
  ) {
    return this.registerMovement(
      input,
      'INITIAL',
      actor,
      context,
      organizationId,
    )
  },

  async registerEntry(
    input: MovementInput,
    actor: { id: string; name: string },
    context: RequestContext,
    organizationId: string,
  ) {
    return this.registerMovement(input, 'ENTRY', actor, context, organizationId)
  },

  async registerExit(
    input: MovementInput,
    actor: { id: string; name: string },
    context: RequestContext,
    organizationId: string,
  ) {
    return this.registerMovement(input, 'EXIT', actor, context, organizationId)
  },

  async registerAdjustment(
    input: MovementInput,
    actor: { id: string; name: string },
    context: RequestContext,
    organizationId: string,
  ) {
    const type = resolveAdjustmentType(input.quantity)
    const quantity = Math.abs(input.quantity)
    return this.registerMovement(
      { ...input, quantity },
      type,
      actor,
      context,
      organizationId,
    )
  },

  async registerMovement(
    input: MovementInput,
    type: MovementType,
    actor: { id: string; name: string },
    context: RequestContext,
    organizationId: string,
  ) {
    try {
      const registration = await inventoryRepository.registerMovement(
        input,
        type,
        actor,
        context,
        organizationId,
      )
      const { movement } = registration

      if (
        !registration.replayed &&
        registration.lowStock &&
        (type === 'EXIT' || type === 'ADJUSTMENT_OUT')
      ) {
        try {
          await databaseService.measure('inventory.low_stock.notify', () =>
            notificationsService.notifyUsersSafely({
              organizationId,
              permission: 'inventory:read',
              type: 'STOCK_LOW',
              preferenceKey: 'stockLow',
              title: 'Stock bajo en inventario',
              message: `El producto ${movement.product.name} (${movement.product.referenceCode?.trim() || 'Sin código'}) tiene stock bajo (${registration.stockAfter} <= ${registration.minimumStock}).`,
              link: '/inventario',
            }),
          )
        } catch {
          // fallo seguro
        }
      }

      return { data: toResponse(movement) }
    } catch (error) {
      const movement = await handleMovementPersistenceError(
        error,
        input.idempotencyKey,
        organizationId,
      )
      return { data: toResponse(movement) }
    }
  },
}
