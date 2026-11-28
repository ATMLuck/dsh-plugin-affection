import assert from 'node:assert/strict'
import test from 'node:test'
import { defaults, makeProfile } from '../src/emotion.ts'
import { Config } from '../src/schema.ts'
import { PresetSettings } from '../src/settings.ts'

function fixture(config = Config({})) {
  const records = new Map()
  const profiles = new Map()
  let analysis = { revision: 0 }
  const models = [{ id: 'analyst', name: '情感分析' }]
  const presets = [{ id: 'coast' }, { id: 'forest' }, { id: 'broken', broken: '无法加载' }]
  const ctx = {
    agentPresets: {
      list: async () => presets,
      async register({id,name}) {
        presets.push({id,name})
        return async () => { presets.splice(presets.findIndex(preset => preset.id === id), 1) }
      },
      acquireScope: async id => ({ key: id, async [Symbol.asyncDispose]() {} }),
    },
    tools: { definitions: id => id === 'coast' ? [{ name: 'search' }] : [] },
    llm: {
      listProviders: () => [{ id: 'active', name: '可用' }, { id: 'down', name: '离线' }],
      async listModels(id) {
        if (id !== 'active') throw new Error('unavailable')
        return models
      },
    },
  }
  const store = new PresetSettings(ctx, {
    get: id => records.get(id),
    entries: () => records.entries(),
    put: async (id, value) => { records.set(id, value) },
  }, { get: () => analysis, set: async value => { analysis = value } }, id => profiles.get(id), config)
  return { store, profiles, records, models }
}

test('reading all roles and their current values does not initialize settings or profiles', async () => {
  const { store, profiles, records } = fixture()
  assert.deepEqual((await store.roster()).map(row => row.enabled), [false,false,false])
  assert.deepEqual((await store.detail('coast')).tools, ['search'])
  assert.equal((await store.detail('forest')).emotion, null)
  assert.equal(records.size + profiles.size, 0)
  const state = makeProfile(defaults, false, Date.now())
  profiles.set('coast', state)
  assert.deepEqual((await store.detail('coast')).emotion.values, {affection:50, ...defaults.initialDrives})
  assert.equal(state.turns, 0)
})

test('competing saves check the same revision inside the write queue and isolate roles', async () => {
  const { store } = fixture()
  const draft = { enabled:true, persona:'{{literal}}', tools:['search'], revision:0 }
  const [first, second] = await Promise.allSettled([store.save('coast',draft), store.save('coast',draft)])
  assert.equal(first.value.revision, 1)
  assert.equal(second.reason.status, 409)
  await assert.rejects(store.save('forest',draft), {status:400})
  await assert.rejects(store.save('forest',{...draft,tools:[],persona:'   '}), {status:400})
  await assert.rejects(store.save('broken',{...draft,tools:[]}), /无法加载/)
  await assert.rejects(store.save('removed',draft), {status:404})
  assert.equal(store.get('forest').revision, 0)
  assert.equal(store.get('coast').persona, '{{literal}}')
  await store.close()
  assert.throws(() => store.save('coast',draft), {status:503})
})

test('created presets retain their identity and label when settings are saved and reloaded', async () => {
  const { store, records } = fixture()
  const created = await store.create({ name:'  角色  ' })
  assert.equal(created.name, '角色')
  assert.ok((await store.roster()).some(row => row.id === created.id))
  assert.equal((await store.detail(created.id)).emotion, null)
  await store.save(created.id, { ...store.get(created.id), persona:'示例' })
  assert.equal(records.get(created.id).createdName, '角色')
  await store.close()
  assert.ok(!(await store.roster()).some(row => row.id === created.id))
  await store.restorePresets()
  assert.ok((await store.roster()).some(row => row.id === created.id))
})

test('analysis selection reads live DSH catalogs, preserves a legacy route and checks concurrent saves', async () => {
  const legacy = { provider: 'old', model: 'legacy' }
  const { store, models } = fixture(Config({ analysisRoute: legacy }))
  const initial = await store.analysisDetail()
  assert.deepEqual(initial.route, legacy)
  assert.deepEqual(initial.providers, [
    { id: 'active', name: '可用', models: [{ id: 'analyst', name: '情感分析' }] },
    { id: 'down', name: '离线', models: [], unavailable: true },
  ])
  const route = { provider: 'active', model: 'analyst' }
  const [first, second] = await Promise.allSettled([
    store.saveAnalysis({ route, revision: 0 }), store.saveAnalysis({ route: null, revision: 0 }),
  ])
  assert.deepEqual(first.value, { route, revision: 1 })
  assert.equal(second.reason.status, 409)
  assert.deepEqual(store.analysisRoute(), route)
  models.pop()
  assert.deepEqual((await store.analysisDetail()).providers[0].models, [])
  assert.deepEqual(store.analysisRoute(), route)
  await assert.rejects(store.saveAnalysis({ route, revision: 1 }), { status: 400 })
  await store.saveAnalysis({ route: null, revision: 1 })
  assert.equal(store.analysisRoute(), undefined)
})
