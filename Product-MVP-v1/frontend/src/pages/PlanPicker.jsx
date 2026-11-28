import React, { useContext, useEffect, useRef, useState } from 'react'
import { Ctx } from '../App.jsx'
import { get, post } from '../api.js'

const ORDER = ['free', 'premium', 'professional', 'champion']

export default function PlanPicker({ onDone, autoPlan }) {
  const { refresh, toast } = useContext(Ctx)
  const [plans, setPlans] = useState(null)
  const [status, setStatus] = useState(null)
  const [busy, setBusy] = useState('')
  const [err, setErr] = useState('')
  const auto = useRef(false)
  const load = async () => { setPlans(await get('/api/billing/plans')); setStatus(await get('/api/billing/status')) }
  useEffect(() => { load() }, [])
  const pay = async (id) => {
    setBusy(id); setErr('')
    try {
      if (id === 'free') { await post('/api/billing/start-free'); toast('Free plan active'); await refresh(); await load(); onDone && onDone(); return }
      if (id === 'trial') { await post('/api/billing/start-trial'); toast('Premium trial started: 7 days'); await refresh(); await load(); onDone && onDone(); return }
      if (plans.mode === 'demo') { await post('/api/billing/demo-activate', { plan: id }); toast('Plan activated (dev mode)'); await refresh(); await load(); onDone && onDone(); return }
      const o = await post('/api/billing/order', { plan: id })
      await new Promise((resolve, reject) => {
        const rz = new window.Razorpay({ key: o.key_id, amount: o.amount, currency: o.currency, name: 'AutoJopps', description: o.plan.name + ' plan, 30 days (incl. 18% GST)', order_id: o.order_id, prefill: o.prefill,
          notes: { plan: id }, theme: { color: '#0E7A66' }, handler: async (resp) => { try { await post('/api/billing/verify', resp); resolve() } catch (e) { reject(e) } }, modal: { ondismiss: () => reject(new Error('payment cancelled')) } })
        rz.open()
      })
      toast('Payment verified; plan active'); await refresh(); await load(); onDone && onDone()
    } catch (x) { setErr(x.message) } finally { setBusy('') }
  }
  useEffect(() => { if (plans && autoPlan && !auto.current && ORDER.concat('trial').includes(autoPlan)) { auto.current = true; pay(autoPlan) } }, [plans, autoPlan])
  if (!plans || !status) return <div>Loading…</div>
  const byId = Object.fromEntries(plans.plans.map(p => [p.id, p]))
  const cur = status.subscription?.plan
  const Card = ({ id, featured }) => {
    const p = byId[id]; if (!p) return null
    const isCur = cur === id
    return <div className="card" style={{ position: 'relative', borderColor: featured ? 'var(--acc)' : (isCur ? 'var(--acc)' : undefined), borderWidth: featured ? 2 : 1 }}>
      {featured && <span className="pill submitted" style={{ position: 'absolute', top: -10, right: 12 }}>Most popular</span>}
      <div className="row" style={{ justifyContent: 'space-between' }}><h3>{p.name}</h3>{isCur && <span className="pill submitted">current</span>}</div>
      <div className="muted small" style={{ minHeight: 34 }}>{p.tagline}</div>
      <div className="kpi" style={{ margin: '6px 0' }}><div className="n">{p.price_inr ? `₹${p.price_inr.toLocaleString('en-IN')}` : '₹0'}<span className="muted" style={{ fontSize: 13 }}> {p.price_inr ? `+ ${p.gst_pct}% GST / month` : 'forever'}</span></div>{p.price_inr ? <div className="muted small">₹{p.price_total_inr.toLocaleString('en-IN')} billed every 30 days</div> : null}</div>
      <ul className="small" style={{ paddingLeft: 18, minHeight: 150 }}>{p.features.map(f => <li key={f}>{f}</li>)}</ul>
      <button className={'btn ' + (featured ? '' : 'sec')} disabled={!!busy || isCur} onClick={() => pay(id)}>
        {busy === id ? 'Working…' : isCur ? 'Current plan' : id === 'free' ? 'Start on Free' : plans.mode === 'demo' ? `Activate (dev mode)` : `Pay ₹${p.price_total_inr.toLocaleString('en-IN')} with Razorpay`}</button>
      {id === 'premium' && !status.trial_used && cur !== 'trial' && <button className="btn sec sm" style={{ marginTop: 8 }} disabled={!!busy} onClick={() => pay('trial')}>or try Premium free for 7 days</button>}
      {id === 'premium' && cur === 'trial' && <p className="small muted" style={{ marginTop: 8 }}>Your Premium trial is running{status.subscription?.ends_at ? ` until ${new Date(status.subscription.ends_at).toLocaleDateString('en-IN')}` : ''}.</p>}
    </div>
  }
  return <div>
    {err && <div className="alert">{err}</div>}
    <div className="grid g4"><Card id="free" /><Card id="premium" featured /><Card id="professional" /><Card id="champion" /></div>
    <p className="small muted" style={{ marginTop: 10 }}>Paid plans renew every 30 days; cancel anytime from this page. Payments by UPI, cards, net banking and wallets through Razorpay; prices are shown before 18% GST; the billed amount includes it. Payment mode: <b>{plans.mode}</b>{plans.mode === 'demo' && ' (add Razorpay keys to .env for a real checkout)'}.</p>
  </div>
}
