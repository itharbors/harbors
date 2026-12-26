import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import {
  ADAPTER_API_VERSION,
  AgentsIndexV1Schema,
  DEFAULT_ONLINE_AGENTS_INDEX_URL,
  describePluginNetworkError,
  MAX_AGENTS_INDEX_BYTES,
  MAX_ONLINE_PLUGIN_REDIRECT_HOPS,
  validateSafeOnlinePluginUrl,
  type AgentsIndexPluginEntry,
  type AgentsIndexV1,
  AgentPluginManifestStrictJsonSchema,
  buildHarborAgentPackageContentCanonical,
  createHarborError,
  err,
  HARBOR_AGENT_PACKAGE_FORMAT,
  HARBOR_VERSION,
  HarborAgentPackageV1Schema,
  isValidAdapterId,
  MAX_HARBOR_AGENT_PACKAGE_BYTES,
  MAX_HARBOR_AGENT_UNPACKED_BYTES,
  MIN_SUPPORTED_ADAPTER_API_MAJOR,
  normalizePluginManifestForPackage,
  ok,
  type AgentPluginManifestJson,
  type HarborAgentPackageV1,
  type Result
} from '@harbor/contracts'
import { validateAgentPluginFolder } from './loader.js'


export function computeBufferSha256(bytes: Buffer | Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export function computeHarborAgentPackageContentSha256(
  manifest: AgentPluginManifestJson,
  bundle?: string
): string {
  const canonical = buildHarborAgentPackageContentCanonical(manifest, bundle)
  return computeBufferSha256(Buffer.from(canonical, 'utf8'))
}

export function encodeHarborAgentPackage(input: {
  readonly manifest: AgentPluginManifestJson
  readonly bundle?: string
}): Result<{
  readonly bytes: Buffer
  readonly pkg: HarborAgentPackageV1
  readonly fileSha256: string
}> {
  const parsedManifest = AgentPluginManifestStrictJsonSchema.safeParse(input.manifest)
  if (!parsedManifest.success) {
    const issue = parsedManifest.error.issues[0]
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `打包清单校验失败：${issue?.path.join('.') || 'manifest'}: ${issue?.message ?? 'invalid'}`
      )
    )
  }
  const manifest = parsedManifest.data
  if (!isValidAdapterId(manifest.id)) {
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `插件 id "${manifest.id}" 须匹配 /^[a-z0-9][a-z0-9-_]{1,47}$/`
      )
    )
  }
  const driver = manifest.driver ?? 'custom'
  if (driver === 'custom') {
    if (typeof input.bundle !== 'string' || input.bundle.trim().length === 0) {
      return err(
        createHarborError('INVALID_ARGUMENT', `custom 驱动插件 "${manifest.id}" 打包缺少 bundle 代码载荷`)
      )
    }
  } else if (input.bundle !== undefined) {
    return err(
      createHarborError('INVALID_ARGUMENT', `${driver} 零代码驱动插件不应包含 JS bundle 载荷`)
    )
  }

  const normalizedManifest = normalizePluginManifestForPackage(manifest)
  const bundle = driver === 'custom' ? input.bundle : undefined
  const sha256 = computeHarborAgentPackageContentSha256(normalizedManifest, bundle)

  const pkg: HarborAgentPackageV1 = {
    format: HARBOR_AGENT_PACKAGE_FORMAT,
    manifest: normalizedManifest,
    ...(bundle !== undefined ? { bundle } : {}),
    sha256
  }

  const jsonBytes = Buffer.from(JSON.stringify(pkg), 'utf8')
  if (jsonBytes.byteLength > MAX_HARBOR_AGENT_UNPACKED_BYTES) {
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `插件包解压体积 (${jsonBytes.byteLength} bytes) 超出 16 MiB 上限`
      )
    )
  }
  const compressed = gzipSync(jsonBytes, { level: 9 })
  if (compressed.byteLength > MAX_HARBOR_AGENT_PACKAGE_BYTES) {
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `插件包压缩体积 (${compressed.byteLength} bytes) 超出 2 MiB 上限`
      )
    )
  }
  return ok({
    bytes: compressed,
    pkg,
    fileSha256: computeBufferSha256(compressed)
  })
}

export function decodeHarborAgentPackage(
  compressedBytes: Buffer
): Result<HarborAgentPackageV1> {
  if (!Buffer.isBuffer(compressedBytes) || compressedBytes.byteLength === 0) {
    return err(createHarborError('INVALID_ARGUMENT', '插件包为空'))
  }
  if (compressedBytes.byteLength > MAX_HARBOR_AGENT_PACKAGE_BYTES) {
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `插件包体积 (${compressedBytes.byteLength} bytes) 超出 2 MiB 上限`
      )
    )
  }

  let unpacked: Buffer
  try {
    unpacked = gunzipSync(compressedBytes, {
      maxOutputLength: MAX_HARBOR_AGENT_UNPACKED_BYTES
    })
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ERR_BUFFER_TOO_LARGE') {
      return err(createHarborError('INVALID_ARGUMENT', '插件包解压体积超出 16 MiB 安全上限'))
    }
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `插件包 Gzip 解压失败：${describePluginNetworkError(cause)}`
      )
    )
  }

  let rawJson: unknown
  try {
    rawJson = JSON.parse(unpacked.toString('utf8'))
  } catch (cause) {
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `插件包 JSON 解析失败：${describePluginNetworkError(cause)}`
      )
    )
  }

  const parsed = HarborAgentPackageV1Schema.safeParse(rawJson)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `插件包格式校验失败（${issue?.path.join('.') || 'package'}: ${issue?.message ?? 'invalid'}）`
      )
    )
  }

  const pkg = parsed.data
  if (!isValidAdapterId(pkg.manifest.id)) {
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `插件包 id "${pkg.manifest.id}" 非法，须匹配 /^[a-z0-9][a-z0-9-_]{1,47}$/`
      )
    )
  }

  const driver = pkg.manifest.driver ?? 'custom'
  if (driver === 'custom') {
    if (typeof pkg.bundle !== 'string' || pkg.bundle.trim().length === 0) {
      return err(
        createHarborError('INVALID_ARGUMENT', `custom 驱动插件包 "${pkg.manifest.id}" 缺少 bundle 代码载荷`)
      )
    }
  } else if (pkg.bundle !== undefined) {
    return err(
      createHarborError('INVALID_ARGUMENT', `${driver} 零代码驱动插件包不应携带 bundle 代码载荷`)
    )
  }

  const expectedSha256 = computeHarborAgentPackageContentSha256(pkg.manifest, pkg.bundle)
  if (pkg.sha256 !== expectedSha256) {
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `插件包内容 SHA-256 校验失败（可能已损坏或被篡改）：expected=${pkg.sha256}, actual=${expectedSha256}`
      )
    )
  }

  return ok(pkg)
}

export async function installHarborAgentPackageToDirectory(
  agentsDir: string,
  pkg: HarborAgentPackageV1,
  options?: {
    readonly hostApiVersion?: string
    readonly minSupportedMajor?: number
    readonly harborVersion?: string
    readonly keepBackup?: boolean
  }
): Promise<
  Result<{
    readonly pluginId: string
    readonly version: string
    readonly destDir: string
    readonly entryFile?: string
    readonly backupDir?: string
  }>
> {
  const id = pkg.manifest.id
  if (!isValidAdapterId(id)) {
    return err(createHarborError('INVALID_ARGUMENT', `非法插件 id "${id}"`))
  }
  const resolvedAgentsDir = path.resolve(agentsDir)
  await mkdir(resolvedAgentsDir, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') {
    await chmod(resolvedAgentsDir, 0o700).catch(() => {})
  }

  const stagingDir = path.join(resolvedAgentsDir, `.staging-${id}-${randomUUID()}`)
  const destDir = path.join(resolvedAgentsDir, id)
  let entryFile: string | undefined

  try {
    await mkdir(stagingDir, { recursive: true, mode: 0o700 })
    if (process.platform !== 'win32') {
      await chmod(stagingDir, 0o700)
    }

    const driver = pkg.manifest.driver ?? 'custom'
    let diskManifest: Record<string, unknown>
    if (driver === 'custom') {
      const bundle = pkg.bundle ?? ''
      const bundleHash = computeBufferSha256(Buffer.from(bundle, 'utf8'))
      entryFile = `./${bundleHash}.mjs`
      const entryAbs = path.join(stagingDir, `${bundleHash}.mjs`)
      await writeFile(entryAbs, bundle, { encoding: 'utf8', mode: 0o600 })
      if (process.platform !== 'win32') {
        await chmod(entryAbs, 0o600)
      }
      diskManifest = {
        ...pkg.manifest,
        driver: 'custom',
        entry: entryFile
      }
    } else {
      diskManifest = { ...pkg.manifest, driver }
      delete diskManifest.entry
    }

    const manifestAbs = path.join(stagingDir, 'adapter.json')
    await writeFile(manifestAbs, `${JSON.stringify(diskManifest, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600
    })
    if (process.platform !== 'win32') {
      await chmod(manifestAbs, 0o600)
    }

    const validated = await validateAgentPluginFolder(stagingDir, {
      pluginSource: 'managed',
      executeEntry: false,
      hostApiVersion: options?.hostApiVersion ?? ADAPTER_API_VERSION,
      minSupportedMajor: options?.minSupportedMajor ?? MIN_SUPPORTED_ADAPTER_API_MAJOR,
      harborVersion: options?.harborVersion ?? HARBOR_VERSION
    })
    if (!validated.ok) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => {})
      return err(
        createHarborError('INVALID_ARGUMENT', validated.diagnostic.message, {
          diagnostic: validated.diagnostic as unknown as Record<string, unknown>
        })
      )
    }

    const backupDir = path.join(resolvedAgentsDir, `.backup-${id}-${randomUUID()}`)
    let movedExisting = false
    try {
      await rename(destDir, backupDir)
      movedExisting = true
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
        throw cause
      }
    }

    try {
      await rename(stagingDir, destDir)
    } catch (cause) {
      if (movedExisting) {
        await rename(backupDir, destDir).catch(() => {})
      }
      throw cause
    }

    if (movedExisting && !options?.keepBackup) {
      await rm(backupDir, { recursive: true, force: true }).catch(() => {})
    }

    return ok({
      pluginId: id,
      version: pkg.manifest.version,
      destDir,
      ...(entryFile ? { entryFile } : {}),
      ...(movedExisting && options?.keepBackup ? { backupDir } : {})
    })
  } catch (cause) {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {})
    return err(
      createHarborError(
        'INTERNAL',
        `写入插件目录失败：${describePluginNetworkError(cause)}`
      )
    )
  }
}

export function assertSafeRegistryUrl(
  rawUrl: string,
  options?: { readonly allowLoopback?: boolean }
): Result<URL> {
  const checked = validateSafeOnlinePluginUrl(rawUrl, options)
  if (!checked.ok) {
    return err(createHarborError('INVALID_ARGUMENT', checked.message))
  }
  return ok(checked.url)
}

export interface FetchBoundedBytesOptions {
  readonly onRetry?: () => void
  readonly onBytes?: (received: number) => void
  readonly allowLoopback?: boolean
  readonly fetchImpl?: typeof fetch
}

export async function fetchBoundedBytes(
  rawUrl: string,
  maxBytes: number,
  timeoutMs = 15_000,
  fetchOptions?: FetchBoundedBytesOptions
): Promise<Result<Buffer>> {
  const attempt = () => fetchBoundedBytesOnce(rawUrl, maxBytes, timeoutMs, fetchOptions).catch(cause => err(createHarborError('UNAVAILABLE', describePluginNetworkError(cause))))
  const first = await attempt()
  if (first.ok || first.error.code !== 'UNAVAILABLE' || first.error.details?.retryable === false) return first
  fetchOptions?.onRetry?.()
  await new Promise(resolve => setTimeout(resolve, 400))
  const second = await attempt()
  if (second.ok) return second
  const message = first.error.message === second.error.message
    ? second.error.message + '（已重试 1 次）'
    : first.error.message + '；重试失败：' + second.error.message
  return { ok: false, error: createHarborError(second.error.code, message) }
}

async function fetchBoundedBytesOnce(
  rawUrl: string,
  maxBytes: number,
  timeoutMs = 15_000,
  fetchOptions?: FetchBoundedBytesOptions
): Promise<Result<Buffer>> {
  const initialCheck = validateSafeOnlinePluginUrl(rawUrl, {
    allowLoopback: fetchOptions?.allowLoopback
  })
  if (!initialCheck.ok) {
    return err(createHarborError('INVALID_ARGUMENT', initialCheck.message))
  }

  // Only allow loopback redirects if the initial URL itself was loopback (and caller allowed it).
  const allowLoopback =
    fetchOptions?.allowLoopback !== undefined
      ? fetchOptions.allowLoopback && initialCheck.isLoopback
      : initialCheck.isLoopback
  const fetchFn = fetchOptions?.fetchImpl ?? fetch

  const signal = AbortSignal.timeout(timeoutMs)
  let currentUrl = initialCheck.url
  let response: Response | undefined

  for (let hop = 0; hop <= MAX_ONLINE_PLUGIN_REDIRECT_HOPS; hop += 1) {
    try {
      response = await fetchFn(currentUrl, {
        redirect: 'manual',
        signal
      })
    } catch (cause) {
      return err(
        createHarborError(
          'UNAVAILABLE',
          `请求线上插件源失败（${rawUrl}）：${describePluginNetworkError(cause)}`
        )
      )
    }

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {})
      if (hop >= MAX_ONLINE_PLUGIN_REDIRECT_HOPS) {
        return err(
          createHarborError(
            'INVALID_ARGUMENT',
            `线上插件源重定向次数超出 ${MAX_ONLINE_PLUGIN_REDIRECT_HOPS} 跳上限（${rawUrl}）`
          )
        )
      }
      const location = response.headers.get('location')?.trim()
      if (!location) {
        return err(
          createHarborError('UNAVAILABLE', `线上插件源返回 HTTP ${response.status} 但缺少 Location 头`)
        )
      }
      let nextHref: string
      try {
        nextHref = new URL(location, currentUrl).href
      } catch {
        return err(createHarborError('INVALID_ARGUMENT', `无效的重定向目标 URL：${location}`))
      }
      const hopCheck = validateSafeOnlinePluginUrl(nextHref, { allowLoopback })
      if (!hopCheck.ok) {
        return err(createHarborError('INVALID_ARGUMENT', hopCheck.message))
      }
      currentUrl = hopCheck.url
      continue
    }

    break
  }

  if (!response) {
    return err(createHarborError('UNAVAILABLE', `请求线上插件源未收到响应（${rawUrl}）`))
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    const status = response.status
    return err(
      createHarborError(
        'UNAVAILABLE',
        `线上插件源返回 HTTP ${status}（${rawUrl}）`, { retryable: status === 408 || status === 429 || status >= 500 }
      )
    )
  }

  const contentLengthHeader = response.headers.get('content-length')
  if (contentLengthHeader) {
    const declared = Number.parseInt(contentLengthHeader, 10)
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => {})
      return err(
        createHarborError(
          'INVALID_ARGUMENT',
          `线上响应体积 (${declared} bytes) 超出安全上限 (${maxBytes} bytes)`
        )
      )
    }
  }

  if (!response.body) {
    return ok(Buffer.alloc(0))
  }

  const chunks: Buffer[] = []
  let total = 0
  const reader = response.body.getReader()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value && value.byteLength > 0) {
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => {})
          return err(
            createHarborError(
              'INVALID_ARGUMENT',
              `线上响应流超出安全上限 (${maxBytes} bytes)，已中止下载`
            )
          )
        }
        fetchOptions?.onBytes?.(total)
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
      }
    }
  } catch (cause) {
    return err(
      createHarborError(
        'UNAVAILABLE',
        `读取线上响应失败：${describePluginNetworkError(cause)}`
      )
    )
  }
  return ok(Buffer.concat(chunks, total))
}

export function resolveOnlineRegistryUrl(overrideUrl?: string): string {
  const trimmed = overrideUrl?.trim() || process.env.HARBOR_AGENT_PLUGIN_REGISTRY_URL?.trim()
  return trimmed || DEFAULT_ONLINE_AGENTS_INDEX_URL
}

export async function fetchVerifiedAgentsIndex(options?: {
  readonly onRetry?: () => void
  readonly registryUrl?: string
  readonly timeoutMs?: number
  readonly fetchImpl?: typeof fetch
}): Promise<
  Result<{
    readonly index: AgentsIndexV1
    readonly registryUrl: string
    readonly allowLoopback: boolean
  }>
> {
  const registryUrl = resolveOnlineRegistryUrl(options?.registryUrl)
  const initial = validateSafeOnlinePluginUrl(registryUrl)
  if (!initial.ok) return err(createHarborError('INVALID_ARGUMENT', initial.message))
  const allowLoopback = initial.isLoopback
  const fetched = await fetchBoundedBytes(registryUrl, MAX_AGENTS_INDEX_BYTES, options?.timeoutMs, {
    allowLoopback, fetchImpl: options?.fetchImpl, onRetry: options?.onRetry
  })
  if (!fetched.ok) return fetched
  const fetchedBytes = fetched.value

  let rawJson: unknown
  try {
    rawJson = JSON.parse(fetchedBytes.toString('utf8'))
  } catch (cause) {
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `线上索引 agents-index.json JSON 解析失败：${describePluginNetworkError(cause)}`
      )
    )
  }

  const parsed = AgentsIndexV1Schema.safeParse(rawJson)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    return err(
      createHarborError(
        'INVALID_ARGUMENT',
        `线上索引格式无效（${issue?.path.join('.') || 'index'}: ${issue?.message ?? 'invalid'}）`
      )
    )
  }

  const index = parsed.data
  for (const entry of index.plugins) {
    const dlCheck = validateSafeOnlinePluginUrl(entry.downloadUrl, { allowLoopback })
    if (!dlCheck.ok) {
      return err(
        createHarborError(
          'INVALID_ARGUMENT',
          `线上索引插件 "${entry.id}" downloadUrl 不安全：${dlCheck.message}`
        )
      )
    }
  }

  return ok({ index, registryUrl, allowLoopback })
}

export async function downloadVerifiedOnlinePackage(
  entry: AgentsIndexPluginEntry,
  options?: {
    readonly onRetry?: () => void
    readonly onBytes?: (received: number) => void
    readonly onVerify?: () => void
    readonly timeoutMs?: number
    readonly allowLoopback?: boolean
    readonly fetchImpl?: typeof fetch
  }
): Promise<Result<HarborAgentPackageV1>> {
  const downloaded = await fetchBoundedBytes(
    entry.downloadUrl,
    MAX_HARBOR_AGENT_PACKAGE_BYTES,
    options?.timeoutMs,
    {
      onRetry: options?.onRetry,
      onBytes: options?.onBytes,
      allowLoopback: options?.allowLoopback,
      fetchImpl: options?.fetchImpl
    }
  )
  if (!downloaded.ok) return downloaded

  options?.onVerify?.()
  if (downloaded.value.byteLength !== entry.size) {
    return err(
      createHarborError(
        'UNAUTHORIZED',
        `线上插件包 "${entry.id}" 字节大小不匹配（index=${entry.size}, actual=${downloaded.value.byteLength}）`
      )
    )
  }

  const actualFileHash = computeBufferSha256(downloaded.value)
  if (actualFileHash !== entry.sha256) {
    return err(
      createHarborError(
        'UNAUTHORIZED',
        `线上插件包 "${entry.id}" SHA-256 哈希不匹配（expected=${entry.sha256}, actual=${actualFileHash}），拒绝安装`
      )
    )
  }

  const decoded = decodeHarborAgentPackage(downloaded.value)
  if (!decoded.ok) return decoded

  if (decoded.value.manifest.id !== entry.id || decoded.value.manifest.version !== entry.version) {
    return err(
      createHarborError(
        'UNAUTHORIZED',
        `线上插件包内清单 (${decoded.value.manifest.id}@${decoded.value.manifest.version}) 与索引 (${entry.id}@${entry.version}) 不一致`
      )
    )
  }

  return decoded
}
