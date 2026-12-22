window.__ModuleLoader__.load({
  id: 'dsh-link-plugin',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback } = React

    function ago(ms) {
      if (!ms) return '暂无记录'
      const seconds = Math.max(0, Math.round((Date.now() - ms) / 1000))
      if (seconds < 10) return '刚刚'
      if (seconds < 60) return `${seconds} 秒前`
      if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`
      return `${Math.floor(seconds / 3600)} 小时前`
    }

    function Dot({ color }) {
      return h('span', {
        style: {
          display: 'inline-block', width: 9, height: 9, borderRadius: '50%', background: color,
          boxShadow: `0 0 0 4px ${color}22`, marginRight: 8, flex: '0 0 auto',
        },
      })
    }

    function StatusCard({ title, color, status, detail, extra }) {
      return h('div', {
        style: {
          border: '1px solid rgba(127,127,127,0.25)', borderRadius: 14, padding: '14px 16px',
          background: 'rgba(127,127,127,0.06)', minHeight: 92, boxSizing: 'border-box',
        },
      },
        h('div', { style: { fontSize: 12, opacity: 0.62, marginBottom: 8, letterSpacing: 0.3 } }, title),
        h('div', { style: { display: 'flex', alignItems: 'center', fontSize: 19, fontWeight: 650 } },
          h(Dot, { color }), status),
        detail ? h('div', { style: { fontSize: 12, opacity: 0.66, marginTop: 7, lineHeight: 1.5 } }, detail) : null,
        extra || null
      )
    }

    const S = {
      page: { padding: '28px 32px 72px', maxWidth: 940, lineHeight: 1.65, color: 'inherit' },
      title: { fontSize: 26, fontWeight: 720, margin: '0 0 8px', letterSpacing: -0.4 },
      sub: { opacity: 0.66, fontSize: 13, margin: '0 0 22px' },
      card: { border: '1px solid rgba(127,127,127,0.25)', borderRadius: 16, padding: 20, marginBottom: 16,
              background: 'rgba(127,127,127,0.06)' },
      muted: { opacity: 0.65, fontSize: 12.5 },
      button: { border: '1px solid rgba(127,127,127,0.25)', borderRadius: 9, padding: '8px 14px',
                background: 'linear-gradient(135deg,#4f6bff,#15a8e8)', color: '#fff', fontSize: 13.5,
                fontWeight: 600, cursor: 'pointer', marginRight: 8 },
      button2: { border: '1px solid rgba(127,127,127,0.28)', borderRadius: 9, padding: '8px 14px',
                 background: 'transparent', color: 'inherit', fontSize: 13.5, cursor: 'pointer', marginRight: 8 },
      code: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 26, letterSpacing: 3,
              fontWeight: 700, margin: '8px 0' },
      warning: { color: '#e07a3f', fontSize: 12.5 },
      deviceRow: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12,
                   padding: '8px 0', borderTop: '1px solid rgba(127,127,127,0.15)', fontSize: 13 },
    }

    function DSHLinkSettings() {
      const [info, setInfo] = useState(null)
      const [error, setError] = useState(null)
      const [busy, setBusy] = useState(false)
      const [revokingId, setRevokingId] = useState(null)
      const [balanceKey, setBalanceKey] = useState('')
      const [savingKey, setSavingKey] = useState(false)
      const [showManualKey, setShowManualKey] = useState(false)
      const [balance, setBalance] = useState(null)
      const [balanceLoading, setBalanceLoading] = useState(false)
      const [copiedLink, setCopiedLink] = useState(false)
      const [revokingAll, setRevokingAll] = useState(false)
      const [updatingPlugin, setUpdatingPlugin] = useState(false)
      const [updateError, setUpdateError] = useState(null)
      const [tick, setTick] = useState(0)

      const refreshBalance = useCallback(async (force = false) => {
        setBalanceLoading(true)
        try {
          const r = await fetch(`/dsh-link/balance${force ? '?force=1' : ''}`, { cache: 'no-store' })
          const j = await r.json()
          setBalance(j)
        } catch (e) {
          setBalance({ ok: false, configured: false, error: e.message || '查询失败' })
        } finally {
          setBalanceLoading(false)
        }
      }, [])

      const refresh = useCallback(async () => {
        const r = await fetch('/dsh-link/info', { cache: 'no-store' })
        const j = await r.json()
        if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`)
        setInfo(j)
        setError(null)
      }, [])

      useEffect(() => {
        let live = true
        refresh().catch((e) => { if (live) setError(e.message) })
        refreshBalance(false).catch(() => {})
        const timer = setInterval(() => { refresh().catch(() => {}) }, 2500)
        return () => { live = false; clearInterval(timer) }
      }, [refresh, refreshBalance])

      async function newPair() {
        setBusy(true)
        setError(null)
        try {
          const r = await fetch('/dsh-link/newpair', { method: 'POST' })
          const j = await r.json()
          if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`)
          setInfo(j)
          setTick((v) => v + 1)
        } catch (e) { setError(e.message) }
        finally { setBusy(false) }
      }

      async function revokeDevice(id) {
        setRevokingId(id)
        setError(null)
        try {
          const r = await fetch('/dsh-link/devices/revoke', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id }),
          })
          const j = await r.json()
          if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`)
          setInfo(j)
        } catch (e) { setError(e.message) }
        finally { setRevokingId(null) }
      }

      async function revokeAllDevices() {
        setRevokingAll(true)
        setError(null)
        try {
          const r = await fetch('/dsh-link/devices/revoke-all', { method: 'POST' })
          const j = await r.json()
          if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`)
          setInfo(j)
        } catch (e) { setError(e.message) }
        finally { setRevokingAll(false) }
      }

      async function copyPairLink(link) {
        if (!link) return
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(link)
          } else {
            const ta = document.createElement('textarea')
            ta.value = link
            ta.style.position = 'fixed'
            ta.style.opacity = '0'
            document.body.appendChild(ta)
            ta.select()
            document.execCommand('copy')
            document.body.removeChild(ta)
          }
          setCopiedLink(true)
          setTimeout(() => setCopiedLink(false), 1800)
        } catch (e) {
          setError(`复制失败：${e.message || e}`)
        }
      }

      async function saveBalanceKey(clear = false) {
        setSavingKey(true)
        setError(null)
        try {
          const r = await fetch('/dsh-link/balance-key', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ apiKey: clear ? '' : balanceKey.trim() }),
          })
          const j = await r.json()
          if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`)
          setInfo(j)
          setBalanceKey('')
          await refreshBalance(true)
        } catch (e) { setError(e.message) }
        finally { setSavingKey(false) }
      }

      async function applyPluginUpdateNow() {
        setUpdatingPlugin(true)
        setUpdateError(null)
        try {
          const r = await fetch('/dsh-link/update/apply', { method: 'POST' })
          const j = await r.json()
          if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`)
          setInfo(j)
        } catch (e) {
          setUpdateError(e.message || '更新失败')
        } finally {
          setUpdatingPlugin(false)
        }
      }

      if (!info) {
        return h('div', { style: S.page },
          h('h1', { style: S.title }, 'DSH Link 手机连接'),
          h('div', { style: S.muted }, error ? `读取失败：${error}` : '正在读取连接状态…'))
      }

      const pair = info.pairing
      const minutes = pair ? Math.max(1, Math.round((pair.expiresAt - Date.now()) / 60000)) : 0
      const relay = info.relay || {}
      const tunnel = info.tunnel || {}
      const phone = info.phone || {}
      const devices = info.deviceList || []
      const remoteOnline = Boolean(relay.connected || tunnel.online)
      const remoteChecking = !remoteOnline && (Boolean(relay.configured) || Boolean(tunnel.checking) || !tunnel.checkedAt)
      const remoteColor = remoteOnline ? '#22c55e' : remoteChecking ? '#f59e0b' : '#ef4444'
      const remoteText = remoteOnline ? '在线' : remoteChecking ? '连接中…' : '离线'
      const phoneConnected = devices.length > 0 || Boolean(phone.online)
      const phoneColor = phoneConnected ? '#22c55e' : '#9ca3af'
      const phoneText = phoneConnected ? '已连接' : '未连接'

      return h('div', { style: S.page },
        h('h1', { style: S.title }, 'DSH Link 手机连接'),
        h('p', { style: S.sub }, '手机配对成功后将保持连接状态，仅展示最近活跃时间；只有手机或电脑任意一方主动断开时才会变为未连接。'),

        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12, marginBottom: 16 } },
          h(StatusCard, {
            title: '插件', color: '#22c55e', status: '运行中',
            detail: info.update && info.update.needsRestart
              ? `v${info.update.updatedTo || info.version}（重启生效） · 网关 :${info.port || '—'}`
              : `v${info.version || '1.0.0'} · 网关 :${info.port || '—'}`,
          }),
          h(StatusCard, {
            title: '远程连接', color: remoteColor, status: remoteText,
            detail: remoteOnline ? '已就绪，可直接扫码连接' : '正在建立远程连接…',
          }),
          h(StatusCard, {
            title: '手机连接', color: phoneColor, status: phoneText,
            detail: phoneConnected
              ? `${devices.length} 台设备 · 最近活跃 ${ago(phone.lastSeenAt)}`
              : '用 App 扫下面的二维码即可连接',
          })
        ),

        info.update && (info.update.hasUpdate || info.update.needsRestart)
          ? h('div', {
              style: {
                ...S.card,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 14,
                flexWrap: 'wrap',
                borderColor: info.update.needsRestart ? 'rgba(34,197,94,0.45)' : 'rgba(79,107,255,0.45)',
                background: info.update.needsRestart ? 'rgba(34,197,94,0.08)' : 'rgba(79,107,255,0.08)',
              },
            },
              h('div', { style: { flex: 1, minWidth: 220 } },
                h('div', { style: { fontWeight: 650, fontSize: 15 } },
                  info.update.needsRestart
                    ? `插件已更新至 v${info.update.updatedTo || info.update.latestVersion}`
                    : `发现插件新版本 v${info.update.latestVersion}`),
                h('div', { style: { ...S.muted, marginTop: 3 } },
                  info.update.needsRestart
                    ? '请重启 DeepSeek Harness 桌面端使新版本生效。'
                    : `当前版本 v${info.update.currentVersion || info.version || '1.0.0'}，点击右侧按钮即可手动更新。`),
                Array.isArray(info.update.releaseNotes) && info.update.releaseNotes.length > 0
                  ? h('ul', { style: { margin: '8px 0 0', paddingLeft: 18, fontSize: 12.5, opacity: 0.86, lineHeight: 1.6 } },
                      info.update.releaseNotes.map((note, idx) => h('li', { key: idx }, note)))
                  : null,
                updateError
                  ? h('div', { style: { ...S.warning, marginTop: 4 } }, `更新失败：${updateError}`)
                  : null),
              info.update.hasUpdate && !info.update.needsRestart
                ? h('button', {
                    style: { ...S.button, marginRight: 0 },
                    onClick: applyPluginUpdateNow,
                    disabled: updatingPlugin || Boolean(info.update.updating),
                  }, (updatingPlugin || info.update.updating) ? '正在更新…' : '立即更新')
                : null)
          : null,

        error ? h('div', { style: { ...S.warning, marginBottom: 12 } }, `状态读取失败：${error}`) : null,

        h('div', { style: S.card },
          pair
            ? h(React.Fragment, null,
                h('div', { style: { fontWeight: 650, fontSize: 16, marginBottom: 10 } }, '用手机扫码连接'),
                h('div', { style: { display: 'flex', gap: 24, flexWrap: 'wrap', alignItems: 'flex-start' } },
                  h('img', {
                    src: `/dsh-link/qr.png?t=${pair.expiresAt}&v=${tick}`,
                    width: 300, height: 300, alt: 'DSH Link 配对二维码',
                    style: { display: 'block', borderRadius: 14, background: '#fff', padding: 8, flex: '0 0 auto' },
                  }),
                  h('div', { style: { minWidth: 220, flex: 1 } },
                    h('div', { style: S.muted }, '配对码'),
                    h('div', { style: S.code }, pair.code),
                    h('div', { style: S.muted }, `约 ${minutes} 分钟内有效，只能用一次。`),
                    info.pairLink
                      ? h('div', { style: { marginTop: 10 } },
                          h('button', {
                            style: { ...S.button2, padding: '5px 11px', fontSize: 12.5, marginRight: 0 },
                            onClick: () => copyPairLink(info.pairLink),
                          }, copiedLink ? '已复制配对链接' : '复制配对链接'))
                      : null,
                    h('div', { style: { ...S.muted, marginTop: 10, lineHeight: 1.7 } },
                      '在 iPhone 的 DSH Link App 中打开连接页 → 点「扫一扫配对二维码」。',
                      h('br'),
                      '若手机已经登录，先在左上角菜单点「断开并清除登录」。')
                  )
                ))
            : h(React.Fragment, null,
                h('div', { style: { fontWeight: 650, fontSize: 16, marginBottom: 6 } }, '还没有有效的配对二维码'),
                h('div', { style: S.muted }, '点下面的按钮生成一个，然后马上用手机扫描。')),
          h('div', { style: { marginTop: 16 } },
            h('button', { style: S.button, onClick: newPair, disabled: busy }, busy ? '正在生成…' : '生成配对二维码'),
            h('button', { style: S.button2, onClick: () => refresh().catch((e) => setError(e.message)) }, '刷新状态'))
        ),

        h('div', { style: S.card },
          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 8 } },
            h('div', { style: { fontWeight: 650, fontSize: 16 } }, '已连接设备'),
            devices.length > 1
              ? h('button', {
                  style: {
                    ...S.button2,
                    padding: '4px 10px',
                    fontSize: 12,
                    marginRight: 0,
                    color: '#ef4444',
                    borderColor: 'rgba(239,68,68,0.35)',
                  },
                  disabled: revokingAll,
                  onClick: revokeAllDevices,
                }, revokingAll ? '断开中…' : '全部断开')
              : null),
          devices.length === 0
            ? h('div', { style: S.muted }, '当前没有已连接的设备。')
            : devices.map((d) => {
                return h('div', { key: d.id, style: S.deviceRow },
                  h('div', null,
                    h('span', { style: { fontWeight: 600 } }, d.name || 'iPhone'),
                    h('span', { style: { ...S.muted, marginLeft: 8 } }, `最近活跃 ${ago(d.lastSeenAt)}`)),
                  h('div', { style: { display: 'flex', alignItems: 'center', gap: 12 } },
                    h('div', { style: { color: '#22c55e' } },
                      h(Dot, { color: '#22c55e' }),
                      '已连接'),
                    h('button', {
                      style: {
                        ...S.button2,
                        padding: '4px 10px',
                        fontSize: 12,
                        marginRight: 0,
                        color: '#ef4444',
                        borderColor: 'rgba(239,68,68,0.35)',
                      },
                      disabled: revokingId === d.id,
                      onClick: () => revokeDevice(d.id),
                    }, revokingId === d.id ? '断开中…' : '断开')))
              })
        ),

        h('div', { style: S.card },
          h('div', { style: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, marginBottom: showManualKey ? 10 : 0 } },
            h('div', { style: { minWidth: 0, flex: 1 } },
              h('div', { style: { fontWeight: 650, fontSize: 16, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
                '账户余额',
                balance && balance.ok && Array.isArray(balance.balances) && balance.balances.length > 0
                  ? h('span', { style: { fontSize: 18, fontWeight: 720, color: balance.lowBalance ? '#f59e0b' : '#22c55e', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' } },
                      balance.balances.map((b) => `${b.currency === 'CNY' ? '¥' : b.currency === 'USD' ? '$' : b.currency + ' '}${b.totalBalance}`).join(' / '))
                  : balanceLoading
                    ? h('span', { style: { ...S.muted, fontWeight: 400 } }, '查询中…')
                    : null,
                balance && balance.ok && balance.lowBalance
                  ? h('span', {
                      style: {
                        fontSize: 11.5, fontWeight: 600, color: '#f59e0b',
                        border: '1px solid rgba(245,158,11,0.45)', borderRadius: 999,
                        padding: '1px 8px', background: 'rgba(245,158,11,0.12)',
                      },
                    }, `余额低于 ${balance.lowBalanceThreshold ?? 5}`)
                  : null),
              balance && balance.ok && Array.isArray(balance.balances) && balance.balances.length > 0
                ? h('div', { style: { ...S.muted, marginTop: 2 } },
                    balance.balances.map((b) => {
                      const sym = b.currency === 'CNY' ? '¥' : b.currency === 'USD' ? '$' : b.currency + ' '
                      const parts = []
                      if (b.toppedUpBalance != null) parts.push(`充值 ${sym}${b.toppedUpBalance}`)
                      if (b.grantedBalance != null) parts.push(`赠金 ${sym}${b.grantedBalance}`)
                      return parts.join(' · ')
                    }).filter(Boolean).join(' / '))
                : null,
              h('div', { style: S.muted },
                balance && balance.ok
                  ? (balance.source === 'file'
                      ? '来源：手动配置的 DeepSeek API Key（仅保存在本机）。'
                      : balance.source === 'dsh'
                        ? '来源：已自动读取 DSH 中的 DeepSeek API Key。'
                        : '来源：已自动读取环境变量中的 DeepSeek API Key。')
                  : balance && balance.error
                    ? balance.error
                    : info.balanceSource === 'file'
                      ? '正在使用手动配置的 DeepSeek API Key（仅保存在本机）。'
                      : info.balanceSource === 'dsh'
                        ? '已自动读取 DSH 中的 DeepSeek API Key，手机端可直接查看余额。'
                        : info.balanceSource === 'env'
                          ? '已自动读取环境变量中的 DeepSeek API Key，手机端可直接查看余额。'
                          : '将自动尝试读取 DSH 中的 DeepSeek API Key；若未检测到可手动填写。')),
            h('div', { style: { display: 'flex', gap: 6, flexShrink: 0 } },
              h('button', {
                style: { ...S.button2, marginRight: 0, padding: '5px 10px', fontSize: 12 },
                disabled: balanceLoading,
                onClick: () => refreshBalance(true),
              }, balanceLoading ? '刷新中…' : '刷新'),
              h('button', {
                style: { ...S.button2, marginRight: 0, padding: '5px 10px', fontSize: 12 },
                onClick: () => setShowManualKey((v) => !v),
              }, showManualKey ? '收起' : '手动覆盖'))),
          showManualKey
            ? h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
                h('input', {
                  type: 'password',
                  value: balanceKey,
                  onChange: (e) => setBalanceKey(e.target.value),
                  placeholder: info.balanceSource === 'file' ? '输入新 Key 以覆盖' : 'sk-…',
                  style: {
                    flex: '1 1 240px',
                    minWidth: 200,
                    padding: '8px 10px',
                    borderRadius: 9,
                    border: '1px solid rgba(127,127,127,0.3)',
                    background: 'transparent',
                    color: 'inherit',
                    fontSize: 13.5,
                  },
                }),
                h('button', {
                  style: S.button,
                  disabled: savingKey || !balanceKey.trim(),
                  onClick: () => saveBalanceKey(false),
                }, savingKey ? '保存中…' : '保存 Key'),
                info.balanceSource === 'file'
                  ? h('button', {
                      style: { ...S.button2, color: '#ef4444', borderColor: 'rgba(239,68,68,0.35)' },
                      disabled: savingKey,
                      onClick: () => saveBalanceKey(true),
                    }, '恢复自动')
                  : null)
            : null
        ),

        h('div', { style: S.muted },
          '网关只监听本机 127.0.0.1，由 dsh-link-plugin 提供；二维码内容为 dshlink://pair?url=…&code=…，不含长期凭证。')
      )
    }

    function SidebarIcon() {
      return h('svg', {
        width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round',
        style: { display: 'block', flexShrink: 0 },
      },
        h('rect', { x: 6, y: 2, width: 12, height: 20, rx: 3 }),
        h('line', { x1: 12, y1: 18, x2: 12.01, y2: 18 }))
    }

    function DSHLinkFooterAction() {
      const [open, setOpen] = useState(false)
      const [dotColor, setDotColor] = useState('#9ca3af')

      useEffect(() => {
        let alive = true
        async function poll() {
          try {
            const r = await fetch('/dsh-link/info', { cache: 'no-store' })
            if (!r.ok) return
            const j = await r.json()
            if (!alive) return
            const relay = j.relay || {}
            const tunnel = j.tunnel || {}
            const remoteOnline = Boolean(relay.connected || tunnel.online)
            const phoneConnected = (j.deviceList && j.deviceList.length > 0) || Boolean(j.phone && j.phone.online)
            if (phoneConnected) setDotColor('#22c55e')
            else if (remoteOnline) setDotColor('#9ca3af')
            else if (relay.configured || tunnel.checking) setDotColor('#f59e0b')
            else setDotColor('#ef4444')
          } catch { /* ignore background status error */ }
        }
        poll()
        const timer = setInterval(poll, 10000)
        return () => { alive = false; clearInterval(timer) }
      }, [])

      useEffect(() => {
        if (!open) return
        const onKey = (e) => { if (e.key === 'Escape') setOpen(false) }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [open])

      return h(React.Fragment, null,
        h('button', {
          type: 'button',
          onClick: () => setOpen(true),
          style: {
            display: 'flex', alignItems: 'center', gap: 9, width: '100%',
            padding: '8px 12px', border: 'none', borderRadius: 8, cursor: 'pointer',
            background: open ? 'rgba(127,127,127,0.16)' : 'transparent',
            color: 'inherit', fontSize: 13.5, fontWeight: 500, textAlign: 'left',
          },
        },
          h(SidebarIcon),
          h('span', { style: { flex: 1 } }, 'DSH Link'),
          h('span', {
            style: {
              width: 7, height: 7, borderRadius: '50%',
              background: dotColor, boxShadow: `0 0 0 3px ${dotColor}22`,
              flexShrink: 0,
            },
          })),
        open
          ? h('div', {
              onClick: () => setOpen(false),
              style: {
                position: 'fixed', inset: 0, zIndex: 9999,
                background: 'rgba(0,0,0,0.45)', backdropFilter: 'blur(4px)',
                display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24,
              },
            },
            h('div', {
              onClick: (e) => e.stopPropagation(),
              style: {
                position: 'relative', width: 'min(920px, 94vw)', maxHeight: '88vh',
                overflowY: 'auto', borderRadius: 18,
                border: '1px solid rgba(127,127,127,0.28)',
                background: 'var(--bg-elevated, var(--background, #18181b))',
                color: 'var(--text-primary, var(--foreground, #f4f4f5))',
                boxShadow: '0 24px 64px rgba(0,0,0,0.45)',
              },
            },
              h('button', {
                type: 'button',
                onClick: () => setOpen(false),
                'aria-label': '关闭',
                style: {
                  position: 'sticky', top: 14, float: 'right', marginRight: 16, zIndex: 2,
                  width: 32, height: 32, borderRadius: '50%',
                  border: '1px solid rgba(127,127,127,0.3)',
                  background: 'rgba(127,127,127,0.18)', color: 'inherit',
                  fontSize: 16, lineHeight: '30px', cursor: 'pointer', textAlign: 'center',
                },
              }, '×'),
              h(DSHLinkSettings)
            ))
          : null
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
          name: 'sidebar.footer.action',
          id: 'dsh-link',
          order: 100,
          label: () => 'DSH Link',
        }, DSHLinkFooterAction))
      },
    }
  },
})
