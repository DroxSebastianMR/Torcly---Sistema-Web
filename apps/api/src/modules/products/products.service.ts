import { Prisma } from '../../generated/prisma/client.js'
import { AppError } from '../../shared/errors/app-error.js'
import type { ProductInputDto } from './products.schemas.js'
import type { RequestContext } from '../auth/auth.types.js'
import {
  productsRepository,
  type ProductRecord,
} from './products.repository.js'
import type {
  ProductFilters,
  ProductInput,
  ProductResponse,
} from './products.types.js'

const positiveMovementTypes = new Set(['INITIAL', 'ENTRY', 'ADJUSTMENT_IN'])

function getStock(product: ProductRecord) {
  return product.inventoryMovements.reduce((stock, movement) => {
    const quantity = Number(movement.quantity)
    return positiveMovementTypes.has(movement.type)
      ? stock + quantity
      : stock - quantity
  }, 0)
}

function toResponse(product: ProductRecord): ProductResponse {
  const stock = getStock(product)
  const minimumStock = Number(product.minimumStock)

  return {
    id: product.id,
    code: product.code,
    barcode: product.barcode,
    referenceCode: product.referenceCode,
    name: product.name,
    description: product.description,
    categoryId: product.categoryId,
    brandId: product.brandId,
    unitId: product.unitId,
    salePrice: Number(product.salePrice),
    minimumStock,
    stock,
    lowStock: product.active && stock <= minimumStock,
    active: product.active,
    category: product.category,
    brand: product.brand,
    unit: product.unit,
    createdAt: product.createdAt.toISOString(),
    updatedAt: product.updatedAt.toISOString(),
  }
}

function mapPersistenceError(error: unknown): never {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2002') {
      throw new AppError(
        409,
        'PRODUCT_DUPLICATE',
        'Ya existe un registro con el mismo código, código de barras o nombre.',
      )
    }

    if (error.code === 'P2003') {
      throw new AppError(
        400,
        'PRODUCT_REFERENCE_INVALID',
        'La categoría, marca o unidad seleccionada no está disponible.',
      )
    }

    if (error.code === 'P2025') {
      throw new AppError(404, 'PRODUCT_NOT_FOUND', 'Producto no encontrado.')
    }
  }

  throw error
}

export const productsService = {
  async list(filters: ProductFilters, organizationId: string) {
    const result = await productsRepository.list(filters, organizationId)
    return {
      data: result.items.map(toResponse),
      pagination: {
        page: filters.page,
        pageSize: filters.pageSize,
        total: result.total,
        totalPages: Math.max(1, Math.ceil(result.total / filters.pageSize)),
      },
    }
  },

  async getById(id: string, organizationId: string) {
    const product = await productsRepository.findById(id, organizationId)
    if (!product)
      throw new AppError(404, 'PRODUCT_NOT_FOUND', 'Producto no encontrado.')
    return { data: toResponse(product) }
  },

  async checkCodeAvailability(
    code: string,
    organizationId: string,
    excludeId?: string,
  ) {
    return {
      data: {
        code,
        available: await productsRepository.isCodeAvailable(
          code,
          organizationId,
          excludeId,
        ),
      },
    }
  },

  async create(
    input: ProductInputDto,
    actorId: string,
    organizationId: string,
    context: RequestContext,
    actorName = actorId,
  ) {
    try {
      return {
        data: toResponse(
          await productsRepository.create(
            input,
            actorId,
            organizationId,
            context,
            actorName,
          ),
        ),
      }
    } catch (error) {
      return mapPersistenceError(error)
    }
  },

  async update(
    id: string,
    input: ProductInput,
    actorId: string,
    organizationId: string,
    context: RequestContext,
  ) {
    try {
      return {
        data: toResponse(
          await productsRepository.update(
            id,
            input,
            actorId,
            organizationId,
            context,
          ),
        ),
      }
    } catch (error) {
      return mapPersistenceError(error)
    }
  },

  async updateStatus(
    id: string,
    active: boolean,
    actorId: string,
    organizationId: string,
    context: RequestContext,
  ) {
    try {
      return {
        data: toResponse(
          await productsRepository.updateStatus(
            id,
            active,
            actorId,
            organizationId,
            context,
          ),
        ),
      }
    } catch (error) {
      return mapPersistenceError(error)
    }
  },

  async getOptions(organizationId: string) {
    return { data: await productsRepository.getOptions(organizationId) }
  },

  async getCatalog(organizationId: string) {
    return { data: await productsRepository.getCatalog(organizationId) }
  },

  async createCategory(name: string, organizationId: string) {
    try {
      return {
        data: await productsRepository.createCategory(name, organizationId),
      }
    } catch (error) {
      return mapPersistenceError(error)
    }
  },

  async createBrand(name: string, organizationId: string) {
    try {
      return {
        data: await productsRepository.createBrand(name, organizationId),
      }
    } catch (error) {
      return mapPersistenceError(error)
    }
  },

  async createUnit(name: string, symbol: string, organizationId: string) {
    try {
      return {
        data: await productsRepository.createUnit(name, symbol, organizationId),
      }
    } catch (error) {
      return mapPersistenceError(error)
    }
  },

  async updateCategory(id: string, name: string, organizationId: string) {
    try {
      return {
        data: await productsRepository.updateCategory(id, name, organizationId),
      }
    } catch (error) {
      return mapPersistenceError(error)
    }
  },

  async updateBrand(id: string, name: string, organizationId: string) {
    try {
      return {
        data: await productsRepository.updateBrand(id, name, organizationId),
      }
    } catch (error) {
      return mapPersistenceError(error)
    }
  },

  async updateUnit(
    id: string,
    name: string,
    symbol: string,
    organizationId: string,
  ) {
    try {
      return {
        data: await productsRepository.updateUnit(
          id,
          name,
          symbol,
          organizationId,
        ),
      }
    } catch (error) {
      return mapPersistenceError(error)
    }
  },

  async updateCategoryStatus(
    id: string,
    active: boolean,
    organizationId: string,
  ) {
    try {
      return {
        data: await productsRepository.updateCategoryStatus(
          id,
          active,
          organizationId,
        ),
      }
    } catch (error) {
      return mapPersistenceError(error)
    }
  },

  async updateBrandStatus(id: string, active: boolean, organizationId: string) {
    try {
      return {
        data: await productsRepository.updateBrandStatus(
          id,
          active,
          organizationId,
        ),
      }
    } catch (error) {
      return mapPersistenceError(error)
    }
  },

  async updateUnitStatus(id: string, active: boolean, organizationId: string) {
    try {
      return {
        data: await productsRepository.updateUnitStatus(
          id,
          active,
          organizationId,
        ),
      }
    } catch (error) {
      return mapPersistenceError(error)
    }
  },
}
