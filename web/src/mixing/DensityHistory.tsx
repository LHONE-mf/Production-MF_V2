export type Density = {
  proposal: {
    hash: string; at: string
    body: {
      authorId: string; measurementId: string; eventId: string
      oldValue: string; newValue: string; reason: string; passed: boolean
      criterion: { unit: string; method: string; comparison: string; value: string }
    }
  }
  approval?: { at: string; body: { authorId: string; eventId: string } }
}

export function DensityHistory({ density }: { density: Density }) {
  const { proposal, approval } = density
  const { oldValue, newValue, reason, passed } = proposal.body
  const { criterion, authorId, measurementId } = proposal.body
  return <div>
    <p>{approval ? 'Утверждённая правка' : 'Предложение автора'} · Плотность {oldValue} → {newValue} {criterion.unit} · {criterion.method} · {criterion.comparison} {criterion.value}
      {' · '}{passed ? 'Соответствует' : 'Не соответствует'}</p>
    <p>Причина · {reason}</p>
    <p>Замер {measurementId} · автор {authorId} · {proposal.at}</p>
    {approval && <p>Утвердил {approval.body.authorId} · {approval.at} · {approval.body.eventId}</p>}
  </div>
}
