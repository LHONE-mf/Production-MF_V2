import type { PoolClient } from 'pg'

export const warehouseSites = "SELECT id FROM workshops WHERE org_id=$1 AND translate(btrim(code),'СКЛАД','склад')='склад'"

export async function singleWarehouse(tx: PoolClient, org: string) {
  const { rows } = await tx.query<{ id: string }>(warehouseSites, [org])
  return rows.length === 1 ? rows[0].id : null
}

export async function placePackage(tx: PoolClient, org: string, lot: string, location: string, position: string,
  unit: { handlingUnitId: string; code: string; kind: string; quantity: string }) {
  await tx.query('INSERT INTO handling_units (org_id,id,lot_id,code,kind) VALUES ($1,$2,$3,$4,$5)',
    [org, unit.handlingUnitId, lot, unit.code.trim(), unit.kind.trim()])
  await tx.query(`INSERT INTO stock_positions (org_id,id,lot_id,handling_unit_id,location_id,physical_quantity)
    VALUES ($1,$2,$3,$4,$5,$6)`, [org, position, lot, unit.handlingUnitId, location, unit.quantity])
}
