export const itemKinds = { raw: 'Сырьё', material: 'Вспомогательный материал', intermediate: 'Полуфабрикат', finished: 'Готовое изделие' }
export type CatalogItem = { itemId: string; sku: string; name: string; kind: keyof typeof itemKinds; unit: string }
export type Inventory = {
  asOf: string;
  locations: { locationId: string; code: string; workshopId: string }[];
  positions: {
    positionId: string; itemId: string; lotId: string; name: string; sku: string; lotNumber: string; packageCode: string; locationCode: string;
    physicalQuantity: string; isolatedQuantity: string; reservedQuantity: string; availableQuantity: string; unit: string;
    roomReceipts?: { transferId: string; receiptId: string; receivedQuantity: string }[];
    qualityState: 'unknown' | 'eligible' | 'restricted'; qualityReason: string | null; canMarkWarehouseDamage?: boolean; warehouseDamaged?: boolean;
  }[];
  movements: {
    movementId: string; incomingCaseId: string | null;
    supplierCharacteristics: { name: string; unit?: string; value?: string }[] | null;
    packageCode: string; locationCode: string; supplier: string; quantity: string; arrivedAt: string;
  }[];
}

export type WarehouseMaterialRequest = {
  operationId: string; orderNumber: string; workshopCode: string; at: string;
  materials: { itemId: string; unit: string; quantity: string }[];
}

export type WarehousePackageOption = {
  itemId: string; handlingUnitId: string; packageCode: string; lotNumber: string; locationCode: string; quantity: string; unit: string;
}

export type WarehouseDispatchReceipt = {
  operationId: string; destinationWorkshopId: string; destinationWorkshopCode: string; dispatchedAt: string;
  transfers: { transferId: string; handlingUnitId: string; packageCode: string; lotId: string; quantity: string; unit: string }[];
}
