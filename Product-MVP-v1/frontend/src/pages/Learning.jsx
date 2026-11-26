import React, { useContext, useEffect, useState } from 'react'
import { Ctx } from '../App.jsx'
import { get, post, put, del } from '../api.js'

export default function Learning() {
  const { toast } = useContext(Ctx)
  const [d, setD] = useState(null)
  const [q, setQ] = useState(''); const [a, setA] = useState('')
  const load = async () => setD(await get('/api/learning'))
  useEffect(() => { load() }, [])
  if (!d) return <div>Loading…</div>
  return <div>
    <div className="topbar"><div><h1>Answer memory</h1><div className="muted small">Screening questions you answered once (in the Chrome tab or here). The extension reuses them, so you are asked less and less. Edit or delete any time; they are yours alone.</div></div></div>
    <div className="card">
      <table><thead><tr><th>Question</th><th>Answer</th><th>Source</th><th>Uses</th><th></th></tr></thead><tbody>
        {d.answers.map(r => <tr key={r.id}><td className="small">{r.question}</td><td><input defaultValue={r.answer} onBlur={async e => { if (e.target.value !== r.answer) { await put(`/api/learning/answers/${r.id}`, { question: r.question, answer: e.target.value }); toast('Updated'); load() } }} /></td>
          <td className="small muted">{r.source}</td><td>{r.uses}</td><td><button className="btn sm bad" onClick={async () => { await del(`/api/learning/answers/${r.id}`); load() }}>×</button></td></tr>)}
        {d.answers.length === 0 && <tr><td colSpan={5} className="muted">Nothing yet. Add the questions portals usually ask you (notice period, current CTC, expected CTC, relocation, years of experience) and the extension will answer them for you.</td></tr>}
      </tbody></table>
      <div className="row" style={{ marginTop: 10 }}><input placeholder="Question, e.g. What is your notice period?" value={q} onChange={e => setQ(e.target.value)} /><input placeholder="Answer" value={a} onChange={e => setA(e.target.value)} /><button className="btn sm" disabled={!q || !a} onClick={async () => { await post('/api/learning/answers', { question: q, answer: a }); setQ(''); setA(''); load() }}>Add</button></div>
    </div>
  </div>
}
