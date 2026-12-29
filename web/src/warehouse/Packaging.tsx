export function total(quantities: string[]) {
  const scale = Math.max(...quantities.map(part => (part.split('.')[1] ?? '').length))
  const digits = quantities.reduce((sum, part) => {
    if (!/^(?:[1-9]\d*(?:\.\d+)?|0\.\d*[1-9]\d*)$/.test(part)) throw new Error('Укажите положительные количества упаковок.')
    const [whole, fraction = ''] = part.split('.')
    return sum + BigInt(whole + fraction.padEnd(scale, '0'))
  }, 0n).toString().padStart(scale + 1, '0')
  return scale ? (digits.slice(0, -scale) + '.' + digits.slice(-scale)).replace(/\.?0+$/, '') : digits
}

export function PackageFields({ packages, setPackages, unit }: {
  packages: string[]; setPackages: React.Dispatch<React.SetStateAction<string[]>>; unit?: string
}) {
  return <>
    {packages.map((key, index) => <fieldset className="quality-fields" key={key}><legend>Упаковка {index + 1}</legend>
      <label>Код<input name={key + '.code'} required maxLength={120} /></label>
      <label>Вид<input name={key + '.kind'} required maxLength={80} /></label>
      <label>Количество {unit}<input name={key + '.quantity'} required inputMode="decimal" maxLength={36} /></label>
      {packages.length > 1 && <button type="button" className="secondary" onClick={() => setPackages(rows => rows.filter(row => row !== key))}>Убрать упаковку</button>}
    </fieldset>)}
    {packages.length < 40 && <button type="button" className="secondary" onClick={() => setPackages(rows => [...rows, crypto.randomUUID()])}>Добавить упаковку</button>}
  </>
}
