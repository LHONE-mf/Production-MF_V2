import { useEffect, useState } from 'react'

const pickPartSize = 262144
const digest = async (contents: ArrayBuffer) =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', contents)), byte => byte.toString(16).padStart(2, '0')).join('')
const asBase64 = (contents: ArrayBuffer) => {
  const bytes = new Uint8Array(contents)
  let binary = ''
  for (let index = 0; index < bytes.length; index++) binary += String.fromCharCode(bytes[index])
  return btoa(binary)
}

export type Original = {
  fileId: string; authorId: string; name: string; mediaType: string; sizeBytes: number; sha256: string;
  verifiedAt: string | null; source: 'supplier' | 'qa';
}

export function Originals({ caseId, canUpload, busy, read, send, run, filesChanged }: {
  caseId: string; canUpload: boolean; busy: boolean;
  read: <T>(path: string) => Promise<T>;
  send: <T>(method: 'PUT' | 'POST', path: string, body?: object) => Promise<T>;
  run: (action: () => Promise<unknown>) => Promise<void>;
  filesChanged?: (files: Original[]) => void;
}) {
  const path = '/incoming-quality/cases/' + caseId + '/files'
  const [files, setFiles] = useState<Original[]>([])
  const [selected, setSelected] = useState<File>()
  const [loadError, setLoadError] = useState('')

  function show(list: Original[]) {
    setFiles(list)
    filesChanged?.(list.filter(row => row.verifiedAt))
    setLoadError('')
  }

  async function load() {
    const list = (await read<{ files: Original[] }>(path)).files
    show(list)
    return list
  }

  useEffect(() => {
    let active = true
    void read<{ files: Original[] }>(path).then(result => {
      if (active) show(result.files)
    }).catch(error => {
      if (active) setLoadError(error instanceof Error ? error.message : 'Документы недоступны.')
    })
    return () => { active = false }
  }, [caseId])

  return <section>
    <h3>Оригиналы документов</h3>
    {loadError && <>
      <p role="alert">{loadError}</p>
      <button type="button" className="secondary" disabled={busy} onClick={() => void run(load)}>Повторить загрузку списка</button>
    </>}
    <ul className="records">{files.map(file => <li key={file.fileId}>
      {file.name} · {file.source === 'supplier' ? 'Поставщик' : 'ОТК'}
      {file.verifiedAt ? <button type="button" className="secondary" disabled={busy} onClick={() => void run(async () => {
        const parts: Uint8Array<ArrayBuffer>[] = []
        for (let part = 0; part < Math.ceil(file.sizeBytes / pickPartSize); part++) {
          const data = await read<{ base64: string }>(path + '/' + file.fileId + '/parts/' + part)
          parts.push(Uint8Array.from(atob(data.base64), character => character.charCodeAt(0)))
        }
        const blob = new Blob(parts, { type: 'application/octet-stream' })
        if (blob.size !== file.sizeBytes || await digest(await blob.arrayBuffer()) !== file.sha256) {
          throw new Error('Проверка целостности оригинала не пройдена.')
        }
        const url = URL.createObjectURL(blob)
        const link = document.createElement('a')
        link.href = url
        link.download = file.name
        link.click()
        setTimeout(() => URL.revokeObjectURL(url), 1000)
      })}>Скачать оригинал</button> : <small>Ожидает передачи и проверки</small>}
    </li>)}</ul>
    {canUpload && <label>Выберите оригинал<input type="file" key={selected ? 'selected' : 'empty'} disabled={busy}
      onChange={event => setSelected(event.target.files?.[0])} /></label>}
    {canUpload && selected && <button type="button" className="secondary" disabled={busy} onClick={() => void run(async () => {
      const chosen = selected
      const contents = await chosen.arrayBuffer()
      const sha256 = await digest(contents)
      const mediaType = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(chosen.type) ? chosen.type : 'application/octet-stream'
      const existing = (await load()).find(row => !row.verifiedAt && row.sha256 === sha256 && row.name === chosen.name && row.mediaType === mediaType)
      const fileId = existing?.fileId ?? crypto.randomUUID()
      const url = path + '/' + fileId
      await send('PUT', url, { name: chosen.name, mediaType, sha256, sizeBytes: contents.byteLength })
      for (let index = 0; index < contents.byteLength; index += pickPartSize) {
        await send('PUT', url + '/parts/' + index / pickPartSize, { base64: asBase64(contents.slice(index, index + pickPartSize)) })
      }
      await send('POST', url + '/verify')
      await load()
      setSelected(undefined)
    })}>Передать {selected.name}</button>}
  </section>
}
