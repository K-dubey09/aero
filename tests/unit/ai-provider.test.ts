import { test } from 'node:test'
import assert from 'node:assert/strict'
import { aiProviderInfo, resolvedGeminiModel } from '../../src/lib/ai-provider'

/** Temporarily swap process.env values, restore afterwards. */
async function withEnv<T>(env: Record<string, string | undefined>, fn: () => Promise<T> | T): Promise<T> {
  const saved: Record<string, string | undefined> = {}
  for (const k of Object.keys(env)) {
    saved[k] = process.env[k]
    if (env[k] === undefined) delete process.env[k]
    else process.env[k] = env[k]
  }
  try {
    return await fn()
  } finally {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  }
}

const NO_KEYS = {
  AI_PROVIDER: undefined,
  GEMINI_API_KEY: undefined,
  GOOGLE_API_KEY: undefined,
  GOOGLE_GENERATIVE_AI_API_KEY: undefined,
  AI_API_KEY: undefined,
  OPENAI_API_KEY: undefined,
  GEMINI_MODEL: undefined,
  AI_MODEL: undefined,
}

test('aiProviderInfo picks native Gemini as soon as GEMINI_API_KEY exists', async () => {
  await withEnv({ ...NO_KEYS, GEMINI_API_KEY: 'test-key' }, () => {
    const info = aiProviderInfo()
    assert.equal(info.provider, 'gemini')
    assert.equal(info.live, true)
    assert.match(info.model, /^gemini/)
  })
})

test('aiProviderInfo honours the GOOGLE_API_KEY alias too', async () => {
  await withEnv({ ...NO_KEYS, GOOGLE_API_KEY: 'test-key' }, () => {
    assert.equal(aiProviderInfo().provider, 'gemini')
  })
})

test('aiProviderInfo falls back to an OpenAI-compatible endpoint', async () => {
  await withEnv(
    {
      ...NO_KEYS,
      AI_API_KEY: 'test-key',
      AI_BASE_URL: 'https://api.groq.com/openai/v1',
      AI_MODEL: 'llama-3.3-70b-versatile',
    },
    () => {
      const info = aiProviderInfo()
      assert.equal(info.provider, 'openai')
      assert.equal(info.model, 'llama-3.3-70b-versatile')
    },
  )
})

test('aiProviderInfo reports "none" (deterministic fallbacks) without any key', async () => {
  await withEnv({ ...NO_KEYS }, () => {
    const info = aiProviderInfo()
    assert.equal(info.provider, 'none')
    assert.equal(info.live, false)
  })
})

test('AI_PROVIDER=gemini forces gemini even when an OpenAI key is also present', async () => {
  await withEnv({ ...NO_KEYS, GEMINI_API_KEY: 'k', AI_API_KEY: 'k2', AI_PROVIDER: 'gemini' }, () => {
    assert.equal(aiProviderInfo().provider, 'gemini')
  })
})

test('resolvedGeminiModel returns the GEMINI_MODEL pin without any network call', async () => {
  await withEnv({ ...NO_KEYS, GEMINI_API_KEY: 'test-key', GEMINI_MODEL: 'gemini-9.9-flash' }, async () => {
    assert.equal(await resolvedGeminiModel(), 'gemini-9.9-flash')
  })
})

test('resolvedGeminiModel returns "" when Gemini is not configured', async () => {
  await withEnv({ ...NO_KEYS }, async () => {
    assert.equal(await resolvedGeminiModel(), '')
  })
})
