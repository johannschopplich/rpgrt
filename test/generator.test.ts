import type { GeneratedModel } from '../scripts/lib/emit.ts'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { buildModel, HEADER_PRESERVING_RECORDS } from '../scripts/lib/emit.ts'
import { toCamelCase } from '../scripts/lib/names.ts'
import { loadTables, resolveEnum, selectStructs } from '../scripts/lib/tables.ts'
import { LCF_FORMATS } from '../src/codec/formats.ts'
import { RECORD_DESCRIPTORS } from '../src/generated/descriptors.ts'

const csvDirectory = join(import.meta.dirname, '../vendor/liblcf-csv')

function fieldOf(model: GeneratedModel, structName: string, key: string) {
  const struct = model.structs.find((candidate) => candidate.name === structName)
  if (struct === undefined) throw new Error(`No generated struct ${structName}`)
  const field = struct.fields.find((candidate) => candidate.key === key)
  if (field === undefined) throw new Error(`No field ${structName}.${key}`)
  return field
}

describe('lsd generator seams', () => {
  const tables = loadTables(csvDirectory)
  let model: GeneratedModel

  beforeAll(() => {
    model = buildModel(tables, selectStructs(tables, ['ldb', 'lmt', 'lmu', 'lsd']))
  })

  it('carries every liblcf field name so the key round-trips back to it', () => {
    // The committed descriptors are the independent side – checking them
    // instead of the freshly built model catches hand edits and emit drift.
    for (const [recordName, descriptor] of Object.entries(RECORD_DESCRIPTORS)) {
      for (const field of descriptor.fields)
        expect(toCamelCase(field.liblcfName), `${recordName}.${field.key}`).toBe(field.key)
    }
    expect(fieldOf(model, 'Terms', 'innAGreeting1').liblcfName).toBe('inn_a_greeting_1')
  })

  it('agrees with the format table on which records preserve a header', () => {
    for (const format of Object.values(LCF_FORMATS))
      expect(HEADER_PRESERVING_RECORDS.has(format.recordName), format.recordName).toBe(
        format.isHeaderPreserving,
      )
  })

  it('gap A flattens SaveMapEventBase fields into inheritors in liblcf order: base first, then own', () => {
    const struct = model.structs.find((candidate) => candidate.name === 'SavePartyLocation')!
    const ids = struct.fields.map((field) => field.id!)
    // Base chunk IDs 0x01–0x55 and the derived struct's own 0x65+ both present.
    expect(ids).toContain(0x01)
    expect(ids).toContain(0x54)
    expect(ids).toContain(0x70)
    // liblcf emits the base's EasyRPG extension chunks (0xC9+) before the
    // derived struct's own 0x65+ – base-then-own, not globally ascending.
    expect(ids.indexOf(0xc9)).toBeLessThan(ids.indexOf(0x65))
  })

  it('gap A applies to SaveVehicleLocation and SaveMapEvent too', () => {
    for (const structName of ['SaveVehicleLocation', 'SaveMapEvent']) {
      const struct = model.structs.find((candidate) => candidate.name === structName)!
      const ids = struct.fields.map((field) => field.id!)
      expect(ids).toContain(0x01)
      expect(ids).toContain(0x55)
    }
  })

  it('gap B resolves symbolic constant and C-expression int defaults', () => {
    expect(fieldOf(model, 'SavePartyLocation', 'panCurrentX').default).toBe(2304)
    expect(fieldOf(model, 'SavePartyLocation', 'panCurrentY').default).toBe(1792)
    expect(fieldOf(model, 'SavePartyLocation', 'panSpeed').default).toBe(16)
  })

  it('gap B unescapes the kEmptyName C string sentinel to U+0001', () => {
    expect(fieldOf(model, 'SaveActor', 'name').default).toBe('\u0001')
    expect(fieldOf(model, 'SaveActor', 'title').default).toBe('\u0001')
  })

  it('gaps D/E leave record-literal and comprehension defaults unset', () => {
    expect(fieldOf(model, 'SaveSystem', 'titleMusic').default).toBeUndefined()
    expect(fieldOf(model, 'SaveSystem', 'cursorSe').default).toBeUndefined()
    expect(fieldOf(model, 'SaveMapInfo', 'lowerTiles').default).toBeUndefined()
    expect(fieldOf(model, 'SaveMapInfo', 'upperTiles').default).toBeUndefined()
  })

  it('gap C aliases the SavePartyLoction_PanState CSV typo to the real enum', () => {
    expect(resolveEnum(tables, 'SavePartyLoction_PanState').enumName).toBe('PanState')
    expect(fieldOf(model, 'SavePartyLocation', 'panState').enumRef).toBe(
      'SavePartyLocationPanState',
    )
  })
})
