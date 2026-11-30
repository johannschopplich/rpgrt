import type { CommandDef } from 'utilful/cli'
import type { EngineVersion, WarningSink } from '../index.ts'
import type { ParsedCatalog } from '../translation/inject.ts'
import type { CollectedUnit, Dump, DumpUnit } from '../translation/units.ts'
import type { LoadedGame } from './game.ts'
import type { EncodingSource, EngineSource } from './resolve.ts'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { defineCommand, log } from 'utilful/cli'
import { LcfError } from '../codec/errors.ts'
import { encodeLcfFile, lcfFormatFor } from '../codec/formats.ts'
import { canonicalEncodingName } from '../encoding.ts'
import { planInjection, resolvePoDumps } from '../translation/inject.ts'
import { parsePoCatalog } from '../translation/po.ts'
import { writeFilesAtomically } from './atomic-write.ts'
import { collectGameUnits, loadGame, toCatalogContext, withFileContext } from './game.ts'
import { describeFileContext, flagHints } from './resolve.ts'

export interface InjectOptions {
  engine?: EngineVersion
  encoding?: string
  onWarning?: WarningSink
}

export interface InjectResult {
  appliedCount: number
  untranslatedCount: number
  /** `#, fuzzy` entries skipped as untranslated (PO input only). */
  fuzzySkippedCount: number
  /** Non-fatal anomalies, e.g. a translation applied over drifted source text. */
  warnings: string[]
  writtenFileNames: string[]
  engine: LoadedGame['engine']
  engineSource: EngineSource
  encoding: string
  encodingSource: EncodingSource
}

type DumpSource = { format: 'json'; filePaths: string[] } | { format: 'po'; filePaths: string[] }

/** Auto-detects the dump format by extension; a directory mixing both aborts. */
function classifyDumpSource(dumpPath: string): DumpSource {
  const stats = statSync(dumpPath, { throwIfNoEntry: false })
  if (stats === undefined) throw new LcfError(`No such file or directory: ${dumpPath}`)
  if (!stats.isDirectory()) {
    const lowerName = dumpPath.toLowerCase()
    if (lowerName.endsWith('.po')) {
      return {
        format: 'po',
        filePaths: [dumpPath],
      }
    }
    if (lowerName.endsWith('.json')) {
      return {
        format: 'json',
        filePaths: [dumpPath],
      }
    }
    throw new LcfError(`${dumpPath} is neither a .po nor a .json dump`)
  }
  const entryNames = readdirSync(dumpPath).sort()
  const poFilePaths = entryNames
    .filter((name) => name.toLowerCase().endsWith('.po'))
    .map((name) => join(dumpPath, name))
  const jsonFilePaths = entryNames
    .filter((name) => name.toLowerCase().endsWith('.json'))
    .map((name) => join(dumpPath, name))
  if (poFilePaths.length > 0 && jsonFilePaths.length > 0)
    throw new LcfError(`${dumpPath} mixes .po and .json dumps – inject one format at a time`)
  if (poFilePaths.length > 0) return { format: 'po', filePaths: poFilePaths }
  if (jsonFilePaths.length > 0) return { format: 'json', filePaths: jsonFilePaths }
  throw new LcfError(`No .po or .json dumps in ${dumpPath}`)
}

function readJsonDumps(filePaths: string[], dumpPath: string): Dump[] {
  const dumps = filePaths.map((filePath) => {
    const jsonText = readFileSync(filePath, 'utf8')
    let parsedValue: unknown
    try {
      parsedValue = JSON.parse(jsonText)
    } catch (error) {
      throw new LcfError(`${filePath} is not valid JSON: ${(error as Error).message}`)
    }
    const dump = parsedValue as Partial<Dump>
    const hasValidShape =
      (dump.engine === '2k' || dump.engine === '2k3') &&
      typeof dump.encoding === 'string' &&
      Array.isArray(dump.units)
    if (!hasValidShape)
      throw new LcfError(
        `${filePath} is not an rpgrt dump (expected engine, encoding, and units keys)`,
      )
    return dump as Dump
  })
  for (const dump of dumps) {
    if (
      dump.engine !== dumps[0]!.engine ||
      canonicalEncodingName(dump.encoding) !== canonicalEncodingName(dumps[0]!.encoding)
    )
      throw new LcfError(
        `Dumps in ${dumpPath} disagree on engine or encoding (${dumps[0]!.engine}/${dumps[0]!.encoding} vs ${dump.engine}/${dump.encoding}) – re-extract them together`,
      )
  }
  return dumps
}

function parsePoCatalogFile(filePath: string): ParsedCatalog {
  const fileName = basename(filePath)
  try {
    return {
      fileName,
      entries: parsePoCatalog(readFileSync(filePath, 'utf8')),
    }
  } catch (error) {
    if (error instanceof LcfError) throw new LcfError(`${fileName}: ${error.rawMessage}`)
    throw error
  }
}

interface ResolvedDumpSource {
  game: LoadedGame
  collectedUnits: CollectedUnit[]
  dumpUnits: DumpUnit[]
  fuzzySkippedCount: number
  abortReasons: string[]
  /** Absent for JSON dumps – merged entries are only countable after planning. */
  untranslatedCount?: number
}

function resolveDumpSource(
  directory: string,
  source: DumpSource,
  dumpPath: string,
  options: InjectOptions,
): ResolvedDumpSource {
  if (source.format === 'po') {
    // PO carries no engine/encoding, and fallback matching needs the collected
    // units, so the game must load before parsing.
    const game = loadGame(directory, {
      ...flagHints(options.engine, options.encoding),
      onWarning: options.onWarning,
    })
    const collectedUnits = collectGameUnits(game)
    const parsedCatalogs = source.filePaths.map(parsePoCatalogFile)
    const resolution = resolvePoDumps(parsedCatalogs, collectedUnits, toCatalogContext(game))
    return {
      game,
      collectedUnits,
      dumpUnits: resolution.units,
      fuzzySkippedCount: resolution.fuzzySkippedCount,
      abortReasons: resolution.abortReasons,
      untranslatedCount: resolution.untranslatedCount,
    }
  }
  const dumps = readJsonDumps(source.filePaths, dumpPath)
  const game = loadGame(directory, {
    engineHint:
      options.engine !== undefined
        ? { engine: options.engine, source: 'flag' }
        : { engine: dumps[0]!.engine, source: 'dump' },
    encodingHint:
      options.encoding !== undefined
        ? { encoding: options.encoding, source: 'flag' }
        : { encoding: dumps[0]!.encoding, source: 'dump' },
    onWarning: options.onWarning,
  })
  return {
    game,
    collectedUnits: collectGameUnits(game),
    dumpUnits: dumps.flatMap((dump) => dump.units),
    fuzzySkippedCount: 0,
    abortReasons: [],
  }
}

export function injectDump(
  directory: string,
  dumpPath: string,
  options: InjectOptions = {},
): InjectResult {
  const source = classifyDumpSource(dumpPath)
  const {
    game,
    collectedUnits,
    dumpUnits,
    fuzzySkippedCount,
    abortReasons: sourceAbortReasons,
    untranslatedCount: poUntranslatedCount,
  } = resolveDumpSource(directory, source, dumpPath, options)

  const plan = planInjection(collectedUnits, dumpUnits, {
    transcoder: game.transcoder,
    encoding: game.encoding,
  })
  const untranslatedCount = poUntranslatedCount ?? plan.untranslatedCount

  const abortReasons = [...sourceAbortReasons, ...plan.abortReasons]
  if (abortReasons.length > 0) {
    const shownAbortReasons = abortReasons.slice(0, 20)
    if (abortReasons.length > shownAbortReasons.length)
      shownAbortReasons.push(`… and ${abortReasons.length - shownAbortReasons.length} more`)
    throw new LcfError(
      `Nothing was written – ${abortReasons.length} translation(s) failed validation:\n${shownAbortReasons.join('\n')}`,
    )
  }

  for (const { collectedUnit, lines } of plan.applications) collectedUnit.applyTranslation(lines)

  const dirtyFileNames = [
    ...new Set(plan.applications.map(({ collectedUnit }) => collectedUnit.fileName)),
  ].sort()
  const codecOptions = { engine: game.engine, transcoder: game.transcoder }
  const pendingWrites = dirtyFileNames.map((fileName) => {
    const record =
      fileName === game.databaseFileName
        ? game.database
        : fileName === game.treeMapFileName
          ? game.treeMap!
          : game.maps.find((map) => map.fileName === fileName)!.mapUnit
    const bytes = withFileContext(fileName, () =>
      encodeLcfFile(record, lcfFormatFor(fileName)!, codecOptions),
    )
    return {
      filePath: join(directory, fileName),
      bytes,
    }
  })
  const writeResult = writeFilesAtomically(pendingWrites)
  const warnings = [...plan.warnings, ...writeResult.warnings]

  return {
    appliedCount: plan.applications.length,
    untranslatedCount,
    fuzzySkippedCount,
    warnings,
    writtenFileNames: dirtyFileNames,
    engine: game.engine,
    engineSource: game.engineSource,
    encoding: game.encoding,
    encodingSource: game.encodingSource,
  }
}

const injectArgs = {
  game: {
    type: 'positional',
    description: 'Path to the game directory (contains RPG_RT.ldb)',
    required: true,
  },
  dump: {
    type: 'positional',
    description: 'strings.json, a .po catalog, or a directory of split dumps',
    required: true,
  },
  engine: {
    type: 'enum',
    options: ['2k', '2k3'],
    description: 'Engine version (overrides the dump metadata)',
  },
  encoding: { type: 'string', description: 'Text encoding (overrides the dump metadata)' },
} as const

export const injectCommand: CommandDef<typeof injectArgs> = defineCommand({
  meta: {
    name: 'inject',
    description: 'Write translated text units from a dump back into the game files',
  },
  args: injectArgs,
  run({ args }) {
    const result = injectDump(args.game, args.dump, {
      engine: args.engine,
      encoding: args.encoding,
      onWarning: (message) => log.warn(message),
    })
    for (const warning of result.warnings) log.warn(warning)
    const fuzzyNote =
      result.fuzzySkippedCount > 0
        ? `, ${result.fuzzySkippedCount} fuzzy entr${
            result.fuzzySkippedCount === 1 ? 'y' : 'ies'
          } skipped`
        : ''
    console.error(
      `${result.appliedCount} translation(s) applied, ${result.untranslatedCount} unit(s) still untranslated${fuzzyNote}`,
    )
    console.error(`  ${describeFileContext(result)}`)
    console.error(
      result.writtenFileNames.length === 0
        ? '  no files written'
        : `  wrote ${result.writtenFileNames.join(', ')}`,
    )
  },
})
