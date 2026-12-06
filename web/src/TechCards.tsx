import { useEffect, useRef, useState } from 'react'
import type { FormEventHandler } from 'react'
import { StageDependenciesEditor, StageDependenciesSummary } from './StageDependencies'
import type { StageDependency } from './StageDependencies'

type Stage = { stage: string; critical: boolean; requirements: string }
type Material = { itemId: string; quantityPerBatch: string }
type Requirements = {
  applicability?: { product: string; format: string; resultKind: 'intermediate' | 'finished'; itemId?: string };
  operations?: Stage[]; stageDependencies?: StageDependency[]; materials?: Material[];
}
type Version = {
  versionId: string; version: number; status: 'draft' | 'proposal' | 'published' | 'withdrawn'; requirements: Requirements;
  reason: string; authorId: string; at: string; decisions: { status: string; severity?: string; reason: string; authorId: string; at: string }[];
}
type Card = { cardId: string; code: string; headVersionId: string; defaultPublishedVersionId: string | null; versions: Version[] }
type Item = { itemId: string; kind: string; sku: string; name: string; unit: string }
type Edit = { cardId: string; code: string; baseVersionId?: string; sourceVersionId?: string; requirements: Requirements }
type Decision = { cardId: string; versionId: string; action: 'publish' | 'withdraw' }
type Props = {
  busy: boolean;
  read: <T>(path: string) => Promise<T>;
  write: (path: string, body: object, key: string) => Promise<unknown>;
  run: (action: () => Promise<unknown>, success?: string) => Promise<void>;
  submit: (action: (data: FormData, form: HTMLFormElement) => Promise<unknown>, success?: string) => FormEventHandler<HTMLFormElement>;
}
const root = '/production-orders/tech-cards'
const statuses = { draft: 'Черновик', proposal: 'Предложение', published: 'Утверждена', withdrawn: 'Отозвана' }

export function TechCards({ busy, read, write, run, submit }: Props) {
  const [cards, setCards] = useState<Card[]>()
  const [items, setItems] = useState<Item[]>([])
  const [edit, setEdit] = useState<Edit>()
  const [decision, setDecision] = useState<Decision>()
  const pending = useRef<{ fingerprint: string; key: string }>(undefined)
  async function load() {
    const [next, catalog] = await Promise.all([read<{ cards: Card[] }>(root), read<{ items: Item[] }>('/items')])
    setCards(next.cards)
    setItems(catalog.items.filter(item => item.kind !== 'finished'))
  }
  useEffect(() => { void run(load) }, [])

  async function save(path: string, body: object) {
    const fingerprint = JSON.stringify([path, body])
    if (pending.current?.fingerprint !== fingerprint) pending.current = { fingerprint, key: crypto.randomUUID() }
    try {
      await write(path, body, pending.current.key)
      pending.current = undefined
    } catch (error) {
      await load()
      throw error
    }
    await load()
  }
  function open(edit: Edit) {
    setEdit(edit)
    setDecision(undefined)
    pending.current = undefined
  }

  return <section className="card">
    <h1>Техкарты</h1>
    <div className="actions">
      <button disabled={busy} onClick={() => open({ cardId: crypto.randomUUID(), code: '', requirements: {} })}>Новая техкарта</button>
      <button className="secondary" disabled={busy} onClick={() => void run(load)}>Обновить</button>
    </div>
    {edit && <CardEditor key={edit.cardId + ':' + (edit.sourceVersionId ?? '')} edit={edit} items={items} busy={busy}
      close={() => setEdit(undefined)} submit={submit} onSave={async (data, requirements) => {
        const reason = String(data.get('reason')).trim()
        if (edit.baseVersionId) {
          await save(root + '/' + edit.cardId + '/versions', { baseVersionId: edit.baseVersionId, reason, requirements })
        } else {
          await save(root, { cardId: edit.cardId, code: String(data.get('code')).trim(), reason, requirements })
        }
        setEdit(undefined)
      }} />}
    {cards?.length === 0 && <p>Техкарт пока нет.</p>}
    <ul className="records">{cards?.map(card => <li key={card.cardId}>
      <h2>{card.code}</h2>
      <ul className="records">{card.versions.map(version => <li key={version.versionId}>
        <strong>Версия {version.version} · {statuses[version.status]}</strong>
        {card.defaultPublishedVersionId === version.versionId && <p className="muted">По умолчанию для нового ПЗ</p>}
        <p>{version.reason} · {new Date(version.at).toLocaleString('ru-RU')}</p>
        <details>
          <summary>Требования и история</summary>
          <p>Автор · {version.authorId}</p>
          {version.requirements.applicability && <p>{version.requirements.applicability.product} · {version.requirements.applicability.format}</p>}
          {version.requirements.operations?.map(stage => <p key={stage.stage}>{stage.stage} · {stage.requirements}
            {stage.critical && ' · Критический старт'}</p>)}
          <StageDependenciesSummary dependencies={version.requirements.stageDependencies} />
          {version.requirements.materials?.map(material => {
            const item = items.find(item => item.itemId === material.itemId)
            return <p key={material.itemId}>{item?.sku ?? material.itemId} · {material.quantityPerBatch} {item?.unit} на замес</p>
          })}
          {version.decisions.map(result => <p key={result.status}>{result.status === 'published' ? 'Утверждение' : 'Отзыв'}
            {' · '}{result.reason} · {new Date(result.at).toLocaleString('ru-RU')} · {result.authorId}</p>)}
        </details>
        <div className="actions">
          <button className="secondary" disabled={busy} onClick={() => open({ cardId: card.cardId, code: card.code,
            baseVersionId: card.headVersionId, sourceVersionId: version.versionId,
            requirements: version.requirements })}>Подготовить новую версию</button>
          {version.status === 'draft' && card.headVersionId === version.versionId && <button disabled={busy} onClick={() => {
            setDecision({ cardId: card.cardId, versionId: version.versionId, action: 'publish' })
            setEdit(undefined)
          }}>Утвердить</button>}
          {version.status === 'published' && <button className="danger" disabled={busy} onClick={() => {
            setDecision({ cardId: card.cardId, versionId: version.versionId, action: 'withdraw' })
            setEdit(undefined)
          }}>Отозвать</button>}
        </div>
        {decision?.versionId === version.versionId && <form key={decision.action} className="inline-form" onSubmit={submit(async data => {
          const severity = decision.action === 'withdraw' ? data.get('severity') : undefined
          await save(root + '/' + decision.cardId + '/versions/' + decision.versionId + '/decision',
            { action: decision.action, reason: String(data.get('reason')).trim(), severity })
          setDecision(undefined)
        }, decision.action === 'publish' ? 'Версия утверждена' : 'Версия отозвана')}>
          <label>Основание<textarea name="reason" required maxLength={500} /></label>
          {decision.action === 'withdraw' && <label>Критичность<select name="severity" defaultValue="" required>
            <option value="" disabled>Выберите критичность</option>
            <option value="critical">Критическая ошибка</option><option value="noncritical">Некритическая ошибка</option>
          </select></label>}
          <button disabled={busy}>Подтвердить</button>
        </form>}
      </li>)}</ul>
    </li>)}</ul>
  </section>
}

function CardEditor({ edit, items, busy, close, submit, onSave }: {
  edit: Edit; items: Item[]; busy: boolean; close: () => void; submit: Props['submit'];
  onSave: (data: FormData, requirements: Requirements) => Promise<void>;
}) {
  const [stages, setStages] = useState(edit.requirements.operations ?? [])
  const [stageDependencies, setStageDependencies] = useState(edit.requirements.stageDependencies)
  const [materials, setMaterials] = useState(edit.requirements.materials ?? [])
  const changeStage = (index: number, stage: Stage) => setStages(stages.map((value, position) => position === index ? stage : value))
  const changeMaterial = (index: number, material: Material) => setMaterials(materials.map((value, position) => position === index ? material : value))
  return <form className="inline-form" onSubmit={submit(async data => {
    const product = String(data.get('product')).trim()
    const format = String(data.get('format')).trim()
    if (Boolean(product) !== Boolean(format)) throw new Error('Заполните изделие и формат вместе')
    const resultKind = data.get('resultKind') as 'intermediate' | 'finished'
    const previous = edit.requirements.applicability
    const itemId = previous?.resultKind === resultKind && previous.product === product ? previous.itemId : undefined
    await onSave(data, {
      ...edit.requirements,
      applicability: product ? { product, format, resultKind, itemId } : undefined,
      operations: stages.map(stage => ({ ...stage, stage: stage.stage.trim(), requirements: stage.requirements.trim() })),
      stageDependencies,
      materials: materials.map(material => ({ ...material, quantityPerBatch: material.quantityPerBatch.trim().replace(',', '.') })),
    })
  }, 'Черновик техкарты сохранён')}>
    {!edit.baseVersionId && <label>Код техкарты<input name="code" required maxLength={80} /></label>}
    <label>Изделие<input name="product" maxLength={160} defaultValue={edit.requirements.applicability?.product} /></label>
    <label>Формат<input name="format" maxLength={80} defaultValue={edit.requirements.applicability?.format} /></label>
    <label>Тип результата<select name="resultKind" defaultValue={edit.requirements.applicability?.resultKind ?? 'finished'}>
      <option value="finished">Готовое изделие</option><option value="intermediate">Полуфабрикат</option>
    </select></label>
    {stages.map((stage, index) => <fieldset key={index} disabled={busy}>
      <legend>Операция</legend>
      <label>Стадия<input required maxLength={80} value={stage.stage} onChange={event => changeStage(index, { ...stage, stage: event.target.value })} /></label>
      <label>Требования<textarea required maxLength={2500} value={stage.requirements}
        onChange={event => changeStage(index, { ...stage, requirements: event.target.value })} /></label>
      <label><input type="checkbox" checked={stage.critical} onChange={event => changeStage(index, { ...stage, critical: event.target.checked })} /> Критический старт</label>
      <button type="button" className="secondary" onClick={() => setStages(stages.filter((_, position) => position !== index))}>Убрать операцию</button>
    </fieldset>)}
    {stages.length < 20 && <button type="button" className="secondary" disabled={busy}
      onClick={() => setStages([...stages, { stage: '', requirements: '', critical: false }])}>Добавить операцию</button>}
    <StageDependenciesEditor dependencies={stageDependencies} stages={stages.map(stage => stage.stage.trim())}
      update={setStageDependencies} disabled={busy} />
    {materials.map((material, index) => <fieldset key={index} disabled={busy}>
      <legend>Материал</legend>
      <label>Номенклатура<select value={material.itemId} required onChange={event => changeMaterial(index, { ...material, itemId: event.target.value })}>
        <option value="" disabled>Выберите материал</option>
        {items.map(item => <option key={item.itemId} value={item.itemId}>{item.sku} · {item.name} · {item.unit}</option>)}
      </select></label>
      <label>Плановое количество на замес<input inputMode="decimal" value={material.quantityPerBatch} required maxLength={36}
        onChange={event => changeMaterial(index, { ...material, quantityPerBatch: event.target.value })} /></label>
      <button type="button" className="secondary" onClick={() => setMaterials(materials.filter((_, position) => position !== index))}>Убрать материал</button>
    </fieldset>)}
    {items.length > 0 && materials.length < 30 && <button type="button" className="secondary" disabled={busy}
      onClick={() => setMaterials([...materials, { itemId: '', quantityPerBatch: '' }])}>Добавить материал</button>}
    <label>Причина изменения<textarea name="reason" required maxLength={500} /></label>
    <button disabled={busy}>Сохранить черновик</button>
    <button type="button" className="secondary" disabled={busy} onClick={close}>Закрыть редактор</button>
  </form>
}
