'use client'

import { useState, useMemo, useEffect, useRef } from 'react'
import { Card, CardContent, CardHeader, CardTitle, CardFooter } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Checkbox } from '@/components/ui/checkbox'
import { Label } from '@/components/ui/label'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger, DialogDescription } from '@/components/ui/dialog'
import { supabase } from '@/lib/supabase'
import { AlertCircle, Image as ImageIcon, ShoppingBag, Trash2, KeyRound, Sparkles, RotateCcw, Clock } from 'lucide-react'
import { format } from 'date-fns'
import { useRouter } from 'next/navigation'
import { id } from 'date-fns/locale'
import { useAppDialog } from '@/components/AppDialogProvider'
import {
  ComboOrderEntry,
  LastMealSuggestion,
  MenuClosedReason,
  PRE_CUTOFF_WARNING_SECONDS,
  TopOrderCombo,
  buildLateOrderRequestWaUrl,
  clearUserSessionStorage,
  fetchLiveSaldoAndValidate,
  fetchProfileOrderSuggestions,
  findProfileFromSession,
  formatCountdown,
  getJakartaClock,
  getJakartaDateTime,
  getLatePermitRemainingSeconds,
  getMenuClosedReason,
  getSecondsUntilCutoff,
  handleFailedSaldoCheck,
  handleOrderError,
  isMenuClosed,
  KantinProfile,
  OrderItemPayload,
  showLateRejectionAlert,
  submitOrderBatch,
} from '@/lib/orderClient'
import { getJakartaWelcomeGreeting, DailyGreetingData } from '@/lib/greetings'
import ClosedMenuDialog, { ClosedMenuDialogTarget } from '@/components/ClosedMenuDialog'
import LateRequestDialog, { LateRequestPreviewItem } from '@/components/LateRequestDialog'

export default function OrderForm({
  profiles,
  menus,
  addons,
  initialOrders,
  initialLateFeatureEnabled = true,
}: {
  profiles: any[]
  menus: any[]
  addons: any[]
  initialOrders: any[]
  initialLateFeatureEnabled?: boolean
}) {
  const { showAlert, showConfirm } = useAppDialog()
  const router = useRouter()
  const [orders, setOrders] = useState(initialOrders)
  const [lateFeatureEnabled, setLateFeatureEnabled] = useState(initialLateFeatureEnabled)
  const [nowMs, setNowMs] = useState<number>(0)
  const [closedDialogTarget, setClosedDialogTarget] = useState<ClosedMenuDialogTarget | null>(null)
  const [pendingLateSubmission, setPendingLateSubmission] = useState<{
    payloads: OrderItemPayload[]
    previewItems: LateRequestPreviewItem[]
    totalPrice: number
    userSaldo: number
    clearCartOnSuccess: boolean
  } | null>(null)
  const notifiedRejectionIdsRef = useRef<Set<string>>(new Set())
  const showAlertRef = useRef(showAlert)
  useEffect(() => {
    showAlertRef.current = showAlert
  }, [showAlert])
  
  // Auth State
  const [activeProfile, setActiveProfile] = useState<KantinProfile | null>(null)
  const [authChecking, setAuthChecking] = useState(true)

  // Pin Reset State
  const [showPinModal, setShowPinModal] = useState(false)
  const [oldPin, setOldPin] = useState('')
  const [newPin, setNewPin] = useState('')
  const [pinMsg, setPinMsg] = useState({ type: '', text: '' })
  const [pinLoading, setPinLoading] = useState(false)

  useEffect(() => {
    const startTimer = setTimeout(() => setNowMs(Date.now()), 0)
    const interval = setInterval(() => setNowMs(Date.now()), 1000)
    return () => {
      clearTimeout(startTimer)
      clearInterval(interval)
    }
  }, [])

  useEffect(() => {
    const savedName = localStorage.getItem('kantin_userName')
    const loginTime = localStorage.getItem('kantin_loginTime')
    
    // Check if missing or expired (1 hour = 3600000 ms)
    if (!savedName || !loginTime || (Date.now() - parseInt(loginTime)) > 3600000) {
      clearUserSessionStorage()
      window.location.href = '/login'
      return
    }
    
    // Prefer profile_id lookup to avoid name collisions, fallback to nama
    const profile = findProfileFromSession(profiles)
    if (profile && profile.status !== 'inactive') {
      setActiveProfile(profile)
      setAuthChecking(false)
    } else {
      clearUserSessionStorage()
      window.location.href = '/login'
    }
  }, [profiles])

  // Realtime listener untuk izin telat 15 menit, update saldo, dan toggle layanan telat
  useEffect(() => {
    if (!activeProfile?.id) return
    const pid = activeProfile.id

    const profileChannel = supabase
      .channel(`user_profile_permit_${pid}`)
      .on(
        'postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'kantin_profiles', filter: `id=eq.${pid}` },
        (payload) => {
          const updated = payload.new as Partial<KantinProfile> | null
          if (updated) {
            setActiveProfile(prev =>
              prev
                ? {
                    ...prev,
                    saldo: typeof updated.saldo === 'number' ? updated.saldo : prev.saldo,
                    late_access_until:
                      updated.late_access_until !== undefined ? updated.late_access_until : prev.late_access_until,
                    late_grace_locked:
                      typeof updated.late_grace_locked === 'boolean'
                        ? updated.late_grace_locked
                        : prev.late_grace_locked,
                    status: updated.status !== undefined ? updated.status : prev.status,
                  }
                : prev
            )
          }
        }
      )
      .subscribe()

    // Sinkronkan centang / unceklis Admin, izin, & penolakan pada pesanan user secara live
    const rejectedBuffer: { id: string; menu_id?: string | null; addon_id?: string | null; harga: number; harga_addon?: number | null }[] = []
    let rejectFlushTimer: ReturnType<typeof setTimeout> | null = null

    const flushRejectedBuffer = () => {
      if (rejectedBuffer.length === 0) return
      const batch = [...rejectedBuffer]
      rejectedBuffer.length = 0
      const names = batch.map(r => {
        const m = menus.find(x => x.id === r.menu_id)
        const a = addons.find(x => x.id === r.addon_id)
        return m?.nama || a?.nama || 'Pesanan'
      })
      const refundTotal = batch.reduce((sum, r) => sum + Number(r.harga || 0) + Number(r.harga_addon || 0), 0)
      showLateRejectionAlert(showAlertRef.current, names, refundTotal)
      setOrders(prev =>
        prev.map(o => (batch.some(b => b.id === o.id) ? { ...o, is_rejection_seen: true } : o))
      )
      supabase.rpc('mark_late_rejections_seen', { p_profile_id: pid }).then(() => {})
    }

    const ordersChannel = supabase
      .channel(`user_orders_sync_${pid}`)
      .on(
        'postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'kantin_orders', filter: `profile_id=eq.${pid}` },
        (payload) => {
          const updated = payload.new as {
            id?: string
            status?: string
            is_recap_checked?: boolean
            admin_note?: string
            harga?: number
            harga_addon?: number
            is_late_order?: boolean
            late_reason?: string | null
            late_batch_id?: string | null
            is_rejection_seen?: boolean
            menu_id?: string | null
            addon_id?: string | null
          } | null
          if (!updated?.id) return

          setOrders(prev =>
            prev.map(o =>
              o.id === updated.id
                ? {
                    ...o,
                    status: updated.status ?? o.status,
                    is_recap_checked: updated.is_recap_checked ?? o.is_recap_checked,
                    admin_note: updated.admin_note ?? o.admin_note,
                    harga: updated.harga ?? o.harga,
                    harga_addon: updated.harga_addon ?? o.harga_addon,
                    is_late_order: updated.is_late_order ?? o.is_late_order,
                    late_reason: updated.late_reason !== undefined ? updated.late_reason : o.late_reason,
                    late_batch_id: updated.late_batch_id !== undefined ? updated.late_batch_id : o.late_batch_id,
                    is_rejection_seen: updated.is_rejection_seen ?? o.is_rejection_seen,
                  }
                : o
            )
          )

          if (updated.status === 'ditolak' && !updated.is_rejection_seen && !notifiedRejectionIdsRef.current.has(updated.id)) {
            notifiedRejectionIdsRef.current.add(updated.id)
            rejectedBuffer.push({
              id: updated.id,
              menu_id: updated.menu_id,
              addon_id: updated.addon_id,
              harga: updated.harga || 0,
              harga_addon: updated.harga_addon || 0,
            })
            if (rejectFlushTimer) clearTimeout(rejectFlushTimer)
            rejectFlushTimer = setTimeout(flushRejectedBuffer, 250)
          }
        }
      )
      .on(
        'postgres_changes',
        { event: 'DELETE', schema: 'public', table: 'kantin_orders', filter: `profile_id=eq.${pid}` },
        (payload) => {
          const oldRow = payload.old as { id?: string } | null
          if (oldRow?.id) {
            setOrders(prev => prev.filter(o => o.id !== oldRow.id))
          }
        }
      )
      .subscribe()

    const settingsChannel = supabase
      .channel(`late_feature_setting_home_${pid}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'kantin_settings', filter: 'key=eq.late_order_feature' },
        (payload) => {
          const row = payload.new as { value?: { enabled?: boolean } } | null
          if (row?.value && typeof row.value.enabled === 'boolean') {
            setLateFeatureEnabled(row.value.enabled)
          }
        }
      )
      .subscribe()

    return () => {
      if (rejectFlushTimer) clearTimeout(rejectFlushTimer)
      supabase.removeChannel(profileChannel)
      supabase.removeChannel(ordersChannel)
      supabase.removeChannel(settingsChannel)
    }
  }, [activeProfile?.id, menus, addons])

  // Cek saat halaman dibuka apakah ada pengajuan telat yang ditolak saat browser sedang tertutup
  useEffect(() => {
    if (!activeProfile?.id) return
    const pid = activeProfile.id
    const unseenRejected = orders.filter(
      o => o.profile_id === pid && o.status === 'ditolak' && !o.is_rejection_seen && !notifiedRejectionIdsRef.current.has(o.id)
    )
    if (unseenRejected.length === 0) return

    unseenRejected.forEach(r => notifiedRejectionIdsRef.current.add(r.id))
    const timer = setTimeout(() => {
      const names = unseenRejected.map(r => r.kantin_menus?.nama || r.kantin_addons?.nama || 'Pesanan')
      const refundTotal = unseenRejected.reduce((sum, r) => sum + Number(r.harga || 0) + Number(r.harga_addon || 0), 0)
      showLateRejectionAlert(showAlertRef.current, names, refundTotal)
      setOrders(prev =>
        prev.map(o => (unseenRejected.some(u => u.id === o.id) ? { ...o, is_rejection_seen: true } : o))
      )
      supabase.rpc('mark_late_rejections_seen', { p_profile_id: pid }).then(() => {})
    }, 150)

    return () => clearTimeout(timer)
  }, [activeProfile?.id, orders])

  // Warteg State
  const [selectedGroup, setSelectedGroup] = useState<string>('')
  const [selectedAddonCategory, setSelectedAddonCategory] = useState<string>('')
  
  const [checkedItems, setCheckedItems] = useState<string[]>([]) // Array of menu & addon IDs
  const [itemNotes, setItemNotes] = useState<Record<string, string>>({}) // Per-item notes
  
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [lastMeal, setLastMeal] = useState<LastMealSuggestion | null>(null)
  const [topCombos, setTopCombos] = useState<TopOrderCombo[]>([])
  const [showSuggestions, setShowSuggestions] = useState(false)
  const [welcomeData, setWelcomeData] = useState<DailyGreetingData>(() => getJakartaWelcomeGreeting(0))
  const todayStr = getJakartaDateTime().dateStr
  
  const [historyOpen, setHistoryOpen] = useState(false)
  const [historyTx, setHistoryTx] = useState<any[]>([])

  const latePermitRemainingSec =
    nowMs > 0 && lateFeatureEnabled
      ? getLatePermitRemainingSeconds(activeProfile?.late_access_until, nowMs)
      : 0
  const hasActiveLatePermit = latePermitRemainingSec > 0 && Boolean(activeProfile?.late_grace_locked)
  const canRequestCutoffItems = lateFeatureEnabled || hasActiveLatePermit

  useEffect(() => {
    const timer = setTimeout(() => {
      setWelcomeData(getJakartaWelcomeGreeting())
    }, 0)
    return () => clearTimeout(timer)
  }, [])

  useEffect(() => {
    if (!activeProfile?.id) return

    const loadSuggestions = async () => {
      const { lastMeal: last, topCombos: combos } = await fetchProfileOrderSuggestions(
        activeProfile.id,
        menus,
        addons,
        todayStr,
        { ignoreCutoff: canRequestCutoffItems }
      )
      setLastMeal(last)
      setTopCombos(combos)

      if (last || combos.length > 0) {
        const loginKey = localStorage.getItem('kantin_loginTime') || 'session'
        const seenKey = `kantin_suggestion_seen_${loginKey}`
        if (!sessionStorage.getItem(seenKey)) {
          sessionStorage.setItem(seenKey, '1')
          setShowSuggestions(true)
        }
      }
    }

    loadSuggestions()
  }, [activeProfile?.id, menus, addons, todayStr, canRequestCutoffItems])

  // Active addons & categories extraction
  const activeAddons = useMemo(() => addons.filter(a => a.is_active !== false), [addons])

  const addonCategories = useMemo(() => {
    const cats = new Set<string>()
    activeAddons.forEach(a => cats.add(a.kategori || 'Lainnya'))
    return Array.from(cats).sort()
  }, [activeAddons])

  const jakartaClock = useMemo(
    () => (nowMs > 0 ? getJakartaClock(nowMs) : getJakartaClock()),
    [nowMs]
  )

  // Groups extraction with open/closed status (sorted: Open A-Z first, Closed A-Z after)
  const menuGroupsInfo = useMemo(() => {
    const currentJakartaTime = jakartaClock.timeStr
    const groupMap = new Map<string, { is_active?: boolean | null; jam_tutup?: string | null }[]>()

    menus.forEach(m => {
      const code = m.kode_unik || ''
      const grp = code.includes('-') ? code.split('-')[0] : 'Menu Lainnya'
      if (!groupMap.has(grp)) groupMap.set(grp, [])
      groupMap.get(grp)!.push(m)
    })

    return Array.from(groupMap.entries())
      .map(([name, groupMenus]) => ({
        name,
        isClosed:
          groupMenus.length > 0 &&
          groupMenus.every(m => isMenuClosed(m, currentJakartaTime, { hasLatePermit: canRequestCutoffItems })),
        isCutoffOnly:
          groupMenus.length > 0 &&
          groupMenus.some(m => m.is_active !== false) &&
          groupMenus.every(m => isMenuClosed(m, currentJakartaTime, { hasLatePermit: false })),
      }))
      .sort((a, b) => {
        if (a.isClosed !== b.isClosed) return a.isClosed ? 1 : -1
        return a.name.localeCompare(b.name, 'id', { sensitivity: 'base' })
      })
  }, [menus, jakartaClock.timeStr, canRequestCutoffItems])

  // Prioritize first OPEN group when user hasn't picked one manually
  const effectiveGroup = selectedGroup || (menuGroupsInfo.find(g => !g.isClosed) || menuGroupsInfo[0])?.name || ''

  // Menus in current group
  const currentGroupMenus = useMemo(() => {
    return menus.filter(m => {
      const code = m.kode_unik || ''
      if (effectiveGroup === 'Menu Lainnya') return !code.includes('-')
      return code.startsWith(effectiveGroup + '-')
    }).sort((a, b) => (a.kode_unik || '').localeCompare(b.kode_unik || ''))
  }, [menus, effectiveGroup])

  // Calculate total price
  const totalPrice = useMemo(() => {
    let total = 0
    checkedItems.forEach(id => {
      const m = menus.find(menu => menu.id === id)
      if (m) total += m.harga
      const a = addons.find(addon => addon.id === id)
      if (a) total += a.harga
    })
    return total
  }, [checkedItems, menus, addons])

  const toggleItem = (
    itemId: string,
    isHabis: boolean,
    closedReason: MenuClosedReason,
    itemName: string,
    jamTutup?: string | null
  ) => {
    if (isHabis) return // Cannot select sold out items

    // Jika ditutup paksa oleh Admin (Tutup Grup), atau fitur telat sedang dimatikan Admin -> blokir & tampilkan kucing
    if (closedReason) {
      setClosedDialogTarget({ menuName: itemName, reason: closedReason, jamTutup })
      return
    }

    setCheckedItems(prev => 
      prev.includes(itemId) ? prev.filter(id => id !== itemId) : [...prev, itemId]
    )
  }

  const finalizeOrderSubmission = async (
    payloads: OrderItemPayload[],
    clearCartOnSuccess: boolean,
    lateReason?: string,
    previewItems?: LateRequestPreviewItem[]
  ) => {
    const p_id = activeProfile?.id
    if (!p_id) return

    const totalOrderPrice = payloads.reduce((sum, item) => sum + item.p_harga + item.p_harga_addon, 0)
    const { orderIds, newSaldo, orderStatus, usedRevision, lateAccessUntil, lateGraceLocked } =
      await submitOrderBatch(p_id, payloads, false, lateReason)

    let newOrders: any[] = []
    if (orderIds.length > 0) {
      const { data: fetchedOrders, error: fetchErr } = await supabase
        .from('kantin_orders')
        .select(`*, kantin_profiles(nama, saldo), kantin_menus(nama, kode_unik, jam_tutup), kantin_addons(nama)`)
        .in('id', orderIds)

      if (!fetchErr && fetchedOrders) {
        newOrders = fetchedOrders
      }
    }

    setActiveProfile((prev) =>
      prev
        ? {
            ...prev,
            saldo: newSaldo !== null ? newSaldo : prev.saldo,
            late_access_until: lateAccessUntil !== undefined ? lateAccessUntil : prev.late_access_until,
            late_grace_locked: lateGraceLocked !== undefined ? lateGraceLocked : prev.late_grace_locked,
          }
        : prev
    )
    setOrders(prev => [...newOrders, ...prev])
    if (clearCartOnSuccess) {
      setCheckedItems([])
      setItemNotes({})
    }
    setPendingLateSubmission(null)
    router.refresh()
    window.dispatchEvent(new Event('kantin_user_updated'))

    if (orderStatus === 'menunggu_izin' && lateReason && previewItems) {
      const waUrl = buildLateOrderRequestWaUrl({
        userName: activeProfile.nama,
        items: previewItems,
        reason: lateReason,
        total: totalOrderPrice,
      })
      window.open(waUrl, '_blank', 'noopener,noreferrer')
      showAlert({
        title: 'Pengajuan Pesanan Telat Terkirim! 🙏',
        message:
          'Pesananmu sudah masuk ke antrian atas Rekapan Mas Yana (saldo sudah dipotong).\n\n' +
          'Jika disetujui, pesanan langsung diproses + kamu dapat waktu revisi 5 menit. Jika ditolak, saldo kembali 100%.',
        type: 'success',
      })
      return
    }

    showAlert({
      title: 'Berhasil',
      message: usedRevision
        ? 'Pesanan revisi Anda berhasil dibuat! Sisa waktu revisi 5 menit tetap berjalan.'
        : 'Pesanan Anda berhasil dibuat!',
      type: 'success',
    })
  }

  const handleOrder = async (e: React.FormEvent) => {
    e.preventDefault()
    if (isSubmitting) return

    if (checkedItems.length === 0) {
      showAlert({ title: "Perhatian", message: "Pilih minimal satu menu atau add-on!", type: "warning" })
      return
    }

    const p_id = activeProfile?.id
    if (!p_id) {
      showAlert({ title: "Sesi Habis", message: "Sesi Anda tidak valid. Silakan login ulang.", type: "error" })
      window.location.href = '/login'
      return
    }

    const { dateStr, timeStr: jakartaTimeStr } = getJakartaDateTime()
    const revisionActiveNow =
      lateFeatureEnabled &&
      Boolean(activeProfile?.late_grace_locked) &&
      getLatePermitRemainingSeconds(activeProfile?.late_access_until) > 0

    let firstCutoffMenu: any = null
    const previewItems: LateRequestPreviewItem[] = []
    const payloads: OrderItemPayload[] = []

    for (const itemId of checkedItems) {
      const isMenu = menus.find(x => x.id === itemId)
      if (isMenu) {
        if (isMenu.is_habis) {
          showAlert({ title: 'Menu Habis', message: `Menu ${isMenu.nama} sedang habis hari ini.`, type: 'warning' })
          return
        }
        if (isMenu.is_active === false) {
          setClosedDialogTarget({ menuName: isMenu.nama, reason: 'inactive', jamTutup: isMenu.jam_tutup })
          return
        }
        const isPastCutoff = !!isMenu.jam_tutup && jakartaTimeStr >= isMenu.jam_tutup.substring(0, 5)
        if (isPastCutoff && !revisionActiveNow && !lateFeatureEnabled) {
          setClosedDialogTarget({ menuName: isMenu.nama, reason: 'cutoff', jamTutup: isMenu.jam_tutup })
          return
        }
        if (isPastCutoff && !firstCutoffMenu) firstCutoffMenu = isMenu

        const note = itemNotes[itemId] || ''
        let txKet = isMenu.nama
        if (note) txKet += ` (${note})`
        payloads.push({
          p_menu_id: isMenu.id,
          p_addon_id: null,
          p_deskripsi_pesanan: note,
          p_deskripsi_addon: '',
          p_harga: isMenu.harga,
          p_harga_addon: 0,
          p_tanggal: dateStr,
          p_tx_ket: txKet,
        })
        previewItems.push({
          nama: isMenu.nama,
          note,
          harga: isMenu.harga,
          isLate: isPastCutoff,
          jamTutup: isMenu.jam_tutup,
        })
        continue
      }

      const isAddon = addons.find(x => x.id === itemId)
      if (isAddon) {
        if (isAddon.is_habis) {
          showAlert({ title: 'Add-On Habis', message: `Add-On ${isAddon.nama} sedang habis hari ini.`, type: 'warning' })
          return
        }
        if (isAddon.is_active === false) {
          setClosedDialogTarget({ menuName: isAddon.nama, reason: 'inactive' })
          return
        }
        const note = itemNotes[itemId] || ''
        let txKet = isAddon.nama
        if (note) txKet += ` (${note})`
        payloads.push({
          p_menu_id: null,
          p_addon_id: isAddon.id,
          p_deskripsi_pesanan: '',
          p_deskripsi_addon: note,
          p_harga: 0,
          p_harga_addon: isAddon.harga,
          p_tanggal: dateStr,
          p_tx_ket: txKet,
        })
        previewItems.push({
          nama: isAddon.nama,
          note,
          harga: isAddon.harga,
          isLate: false,
        })
      }
    }

    if (payloads.length === 0) {
      showAlert({ title: "Perhatian", message: "Tidak ada item valid untuk dipesan.", type: "warning" })
      return
    }

    setIsSubmitting(true)

    try {
      // Cek saldo live di DB: saldo akhir dikurang total pesanan tidak boleh minus (< 0)
      const totalOrderPrice = payloads.reduce((sum, item) => sum + item.p_harga + item.p_harga_addon, 0)
      const saldoCheck = await fetchLiveSaldoAndValidate(p_id, totalOrderPrice)
      if (!saldoCheck.ok) {
        setActiveProfile((prev) => prev ? { ...prev, saldo: saldoCheck.saldo } : prev)
        await handleFailedSaldoCheck(saldoCheck, { showAlert, showConfirm }, () => router.push('/topup'))
        return
      }

      // Jika ada menu lewat jam tutup & belum dalam masa revisi 5 menit -> masuk dialog Alasan + WA (seluruh keranjang campur!)
      if (firstCutoffMenu && !revisionActiveNow) {
        setPendingLateSubmission({
          payloads,
          previewItems,
          totalPrice: totalOrderPrice,
          userSaldo: saldoCheck.saldo,
          clearCartOnSuccess: true,
        })
        return
      }

      await finalizeOrderSubmission(payloads, true)
    } catch (e: any) {
      await handleOrderError(e, { showAlert, showConfirm }, () => router.push('/topup'), 'Gagal memproses pesanan: ')
    } finally {
      setIsSubmitting(false)
    }
  }

  const reorderEntries = async (
    entries: ComboOrderEntry[],
    confirmTitle: string,
    confirmHeader: string
  ) => {
    if (isSubmitting || entries.length === 0) return

    const p_id = activeProfile?.id
    if (!p_id) return

    setShowSuggestions(false)

    const { dateStr, timeStr: jakartaTimeStr } = getJakartaDateTime()
    const revisionActiveNow =
      lateFeatureEnabled &&
      Boolean(activeProfile?.late_grace_locked) &&
      getLatePermitRemainingSeconds(activeProfile?.late_access_until) > 0

    let hasCutoffItem = false
    const availableEntries: { entry: ComboOrderEntry; liveMenu?: any; liveAddon?: any; isLate: boolean }[] = []

    for (const entry of entries) {
      if (entry.menu_id) {
        const liveMenu = menus.find(m => m.id === entry.menu_id)
        if (!liveMenu || liveMenu.is_active === false) {
          setClosedDialogTarget({ menuName: liveMenu?.nama || entry.nama, reason: 'inactive' })
          return
        }
        if (liveMenu.is_habis) {
          showAlert({
            title: 'Menu Habis',
            message: `Menu ${liveMenu.nama} sedang habis hari ini. Silakan pilih menu lain ya.`,
            type: 'warning',
          })
          return
        }
        const isPastCutoff = !!liveMenu.jam_tutup && jakartaTimeStr >= liveMenu.jam_tutup.substring(0, 5)
        if (isPastCutoff && !revisionActiveNow && !lateFeatureEnabled) {
          setClosedDialogTarget({ menuName: liveMenu.nama, reason: 'cutoff', jamTutup: liveMenu.jam_tutup })
          return
        }
        if (isPastCutoff) hasCutoffItem = true
        availableEntries.push({ entry, liveMenu, isLate: isPastCutoff })
      } else if (entry.addon_id) {
        const liveAddon = addons.find(a => a.id === entry.addon_id)
        if (!liveAddon || liveAddon.is_active === false) {
          setClosedDialogTarget({ menuName: liveAddon?.nama || entry.nama, reason: 'inactive' })
          return
        }
        if (liveAddon.is_habis) {
          showAlert({
            title: 'Add-On Habis',
            message: `Add-On ${liveAddon.nama} sedang habis hari ini. Silakan pilih menu lain ya.`,
            type: 'warning',
          })
          return
        }
        availableEntries.push({ entry, liveAddon, isLate: false })
      }
    }

    if (availableEntries.length === 0) {
      showAlert({ title: 'Perhatian', message: 'Item pesanan tidak ditemukan di daftar menu aktif.', type: 'warning' })
      return
    }

    const payloads: OrderItemPayload[] = availableEntries.map(({ entry, liveMenu, liveAddon }) => {
      const isMenu = !!liveMenu
      const note = isMenu ? entry.note : entry.addonNote
      const price = (isMenu ? liveMenu.harga : liveAddon?.harga) || 0
      let txKet = isMenu ? liveMenu.nama : liveAddon.nama
      if (note) txKet += ` (${note})`

      return {
        p_menu_id: isMenu ? liveMenu.id : null,
        p_addon_id: !isMenu ? liveAddon.id : null,
        p_deskripsi_pesanan: isMenu ? note : '',
        p_deskripsi_addon: !isMenu ? note : '',
        p_harga: isMenu ? price : 0,
        p_harga_addon: !isMenu ? price : 0,
        p_tanggal: dateStr,
        p_tx_ket: txKet,
      }
    })

    const estimatedTotal = payloads.reduce((sum, item) => sum + item.p_harga + item.p_harga_addon, 0)

    // Jika ada item lewat jam tutup dan tidak sedang revisi 5 menit -> langsung ke dialog Alasan + WA setelah cek saldo
    if (hasCutoffItem && !revisionActiveNow) {
      setIsSubmitting(true)
      try {
        const saldoCheck = await fetchLiveSaldoAndValidate(p_id, estimatedTotal)
        if (!saldoCheck.ok) {
          setActiveProfile((prev) => prev ? { ...prev, saldo: saldoCheck.saldo } : prev)
          await handleFailedSaldoCheck(saldoCheck, { showAlert, showConfirm }, () => router.push('/topup'))
          return
        }
        const previewItems: LateRequestPreviewItem[] = availableEntries.map(({ entry, liveMenu, liveAddon, isLate }) => ({
          nama: liveMenu?.nama || liveAddon?.nama || entry.nama,
          note: entry.note || entry.addonNote,
          harga: (liveMenu ? liveMenu.harga : liveAddon?.harga) || 0,
          isLate,
          jamTutup: liveMenu?.jam_tutup,
        }))
        setPendingLateSubmission({
          payloads,
          previewItems,
          totalPrice: estimatedTotal,
          userSaldo: saldoCheck.saldo,
          clearCartOnSuccess: false,
        })
      } finally {
        setIsSubmitting(false)
      }
      return
    }

    const itemLines = availableEntries.map(({ entry, liveMenu, liveAddon }) => {
      const name = liveMenu?.nama || liveAddon?.nama || entry.nama
      const note = entry.note || entry.addonNote
      const price = (liveMenu ? liveMenu.harga : liveAddon?.harga) || 0
      return `- ${name}${note ? ` (${note})` : ''} • Rp ${price.toLocaleString('id-ID')}`
    }).join('\n')

    const proceed = await showConfirm({
      title: confirmTitle,
      message: `${confirmHeader}\n\n${itemLines}\n\nTotal: Rp ${estimatedTotal.toLocaleString('id-ID')}`,
      confirmText: 'Ya, Pesan Sekarang',
      cancelText: 'Batal',
    })
    if (!proceed) return

    setIsSubmitting(true)
    try {
      const saldoCheck = await fetchLiveSaldoAndValidate(p_id, estimatedTotal)
      if (!saldoCheck.ok) {
        setActiveProfile((prev) => prev ? { ...prev, saldo: saldoCheck.saldo } : prev)
        await handleFailedSaldoCheck(saldoCheck, { showAlert, showConfirm }, () => router.push('/topup'))
        return
      }
      await finalizeOrderSubmission(payloads, false)
    } catch (e: any) {
      await handleOrderError(e, { showAlert, showConfirm }, () => router.push('/topup'), 'Gagal memproses pesanan: ')
    } finally {
      setIsSubmitting(false)
    }
  }

  const handleConfirmLateSubmission = async (reason: string) => {
    if (!pendingLateSubmission || isSubmitting) return
    setIsSubmitting(true)
    try {
      await finalizeOrderSubmission(
        pendingLateSubmission.payloads,
        pendingLateSubmission.clearCartOnSuccess,
        reason,
        pendingLateSubmission.previewItems
      )
    } catch (e: any) {
      await handleOrderError(e, { showAlert, showConfirm }, () => router.push('/topup'), 'Gagal mengajukan pesanan telat: ')
    } finally {
      setIsSubmitting(false)
    }
  }

  const handleReorder = async () => {
    if (!lastMeal || lastMeal.entries.length === 0) return
    await reorderEntries(
      lastMeal.entries,
      'Ulangi Pesanan Terakhir',
      `Apakah Anda ingin memesan ulang pesanan terakhir Anda (${lastMeal.date})?`
    )
  }

  const handleOrderCombo = async (combo: TopOrderCombo, rankIndex: number) => {
    await reorderEntries(
      combo.items,
      `Pesan Lagi Favorit #${rankIndex + 1}`,
      `Pesan kombinasi favorit yang sudah ${combo.count}x Anda pesan?`
    )
  }

  const handleDelete = async (orderId: string) => {
    const order = orders.find(o => o.id === orderId)
    if (!order) return

    if (order.status !== 'menunggu_izin' && (order.status !== 'pending' || order.is_recap_checked)) {
      showAlert({
        title: "Sudah Dicentang Admin",
        message: "Pesanan ini sudah dicentang/diproses oleh Mas Yana sehingga tidak bisa dihapus (kecuali di-unceklis oleh Admin).",
        type: "warning"
      })
      return
    }
    
    // Pengajuan 'menunggu_izin' boleh dibatalkan sebelum diproses Admin;
    // pesanan 'pending' pasca jam tutup hanya boleh dibatalkan dalam masa revisi 5 menit
    if (order.status === 'pending' && order.kantin_menus?.jam_tutup) {
      const jamTutup = order.kantin_menus.jam_tutup
      const jakartaTimeStr = getJakartaDateTime().timeStr
      
      if (jakartaTimeStr >= jamTutup.substring(0, 5)) {
        const isWithinRevision = Boolean(order.is_late_order) && hasActiveLatePermit

        if (!isWithinRevision) {
          showAlert({
            title: "Batas Waktu Lewat",
            message: `Waktu pembatalan untuk menu ini sudah ditutup (Batas: ${jamTutup.substring(0, 5)}).\nSilakan hubungi admin secara langsung jika ada perubahan mendesak.`,
            type: "error"
          })
          return
        }
      }
    }
    
    const confirmDelete = await showConfirm({
      title: order.status === 'menunggu_izin' ? 'Batalkan Pengajuan Telat' : 'Batalkan Pesanan',
      message: `Hapus pesanan ${order.kantin_menus?.nama || order.kantin_addons?.nama}?\nSaldo akan dikembalikan secara otomatis.`,
      confirmText: "Ya, Batalkan",
      variant: "destructive"
    })
    if (!confirmDelete) return

    try {
      const { error } = await supabase.rpc('cancel_user_order', { p_order_id: orderId })
      
      if (error) throw error

      const refundedAmount = Number(order.harga || 0) + Number(order.harga_addon || 0)
      setActiveProfile(prev => prev ? { ...prev, saldo: prev.saldo + refundedAmount } : prev)
      setOrders(orders.filter(o => o.id !== orderId))
      router.refresh()
      window.dispatchEvent(new Event('kantin_user_updated'))
      showAlert({ title: "Dibatalkan", message: "Pesanan berhasil dibatalkan dan saldo telah kembali.", type: "success" })
    } catch (e: any) {
      showAlert({ title: "Gagal", message: "Gagal membatalkan pesanan. " + e.message, type: "error" })
    }
  }

  const handleChangePin = async (e: React.FormEvent) => {
    e.preventDefault()
    setPinMsg({ type: '', text: '' })

    if (newPin.length !== 5) {
      setPinMsg({ type: 'error', text: 'PIN baru harus 5 digit angka.' })
      return
    }
    if (oldPin === newPin) {
      setPinMsg({ type: 'error', text: 'PIN baru tidak boleh sama dengan PIN lama.' })
      return
    }

    if (!activeProfile) return

    setPinLoading(true)
    try {
      const { error } = await supabase.rpc('change_user_pin', {
        p_profile_id: activeProfile.id,
        p_old_pin: oldPin,
        p_new_pin: newPin
      })

      if (error) {
        if (error.message.includes('PIN Lama Salah')) {
          setPinMsg({ type: 'error', text: 'PIN Lama salah.' })
          return
        }
        throw error
      }

      setPinMsg({ type: 'success', text: 'PIN berhasil diubah!' })
      setOldPin('')
      setNewPin('')
      setTimeout(() => setShowPinModal(false), 2000)
    } catch (e: any) {
      setPinMsg({ type: 'error', text: 'Gagal mengubah PIN: ' + e.message })
    } finally {
      setPinLoading(false)
    }
  }

  // Filter orders for active user
  const myOrders = useMemo(() => {
    if (!activeProfile) return []
    return orders.filter(o => o.kantin_profiles?.nama === activeProfile.nama)
  }, [orders, activeProfile])

  const openHistory = async () => {
    if (!activeProfile?.id) return
    const { data } = await supabase
      .from('kantin_transactions')
      .select('*')
      .eq('profile_id', activeProfile.id)
      .order('created_at', { ascending: false })
      .limit(20)
    setHistoryTx(data || [])
    setHistoryOpen(true)
  }

  if (authChecking) {
    return <div className="min-h-[50vh] flex items-center justify-center">Memeriksa sesi...</div>
  }

  const selectedGroupClosed = menuGroupsInfo.find(g => g.name === effectiveGroup)?.isClosed ?? false

  return (
    <div className="space-y-4 md:space-y-6">
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 md:gap-6 items-start pb-40 lg:pb-8">
      {/* LEFT COLUMN: MENU SELECTION */}
      <div className="lg:col-span-8 space-y-4">
        
        {/* PERSISTENT DEBT WARNING BANNER */}
        {(activeProfile?.saldo ?? 0) < 0 && (
          <div className="bg-red-600 text-white p-3.5 rounded-xl shadow-md border-2 border-red-700 animate-pulse">
            <div className="flex items-start gap-2.5">
              <AlertCircle className="h-5 w-5 shrink-0 mt-0.5" />
              <div>
                <h3 className="font-black text-xs uppercase tracking-wider">PERINGATAN TUNGGAKAN!</h3>
                <p className="text-xs mt-1 font-medium">
                  Hutang <strong>Rp {Math.abs(activeProfile?.saldo ?? 0).toLocaleString('id-ID')}</strong>. Yuk top up dulu agar pesananmu bisa diproses!
                </p>
                <a href="/topup" className="inline-block mt-2 bg-white text-red-700 px-3 py-1 text-xs font-bold rounded-lg hover:bg-red-50">
                  Top-Up Sekarang ↗
                </a>
              </div>
            </div>
          </div>
        )}

        {/* Welcome & User Info Card — Gold & White */}
        <div className="bg-white shadow-xs border border-amber-200 p-3.5 md:p-4 rounded-xl space-y-3">
          {/* Sweet Daily Welcome Remark */}
          <div className="bg-gradient-to-r from-amber-50 via-yellow-50/80 to-white border border-amber-200/80 rounded-xl px-3.5 py-2.5">
            <p className="text-xs md:text-sm font-black text-amber-900">
              {welcomeData.timeGreeting}, {activeProfile?.nama}! ✨
            </p>
            <p className="text-[11px] md:text-xs text-amber-800/90 mt-0.5 leading-relaxed">
              {welcomeData.sweetRemark}
            </p>
          </div>

          <div className="flex justify-between items-center gap-2">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="bg-amber-100 text-amber-800 border border-amber-200 w-9 h-9 md:w-10 md:h-10 flex items-center justify-center rounded-full font-black text-sm md:text-base shrink-0">
                {activeProfile?.nama?.charAt(0).toUpperCase()}
              </div>
              <div className="min-w-0">
                <p className="text-sm font-black text-slate-800 leading-tight truncate">{activeProfile?.nama}</p>
                <p className="text-[11px] text-slate-400 leading-tight truncate">{activeProfile?.divisi || 'Tanpa Divisi'}</p>
              </div>
            </div>
            <div className="flex items-center gap-1.5 shrink-0 flex-wrap justify-end">
              {(lastMeal || topCombos.length > 0) && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setShowSuggestions(true)}
                  className="text-amber-700 border-amber-300 bg-amber-50/70 hover:bg-amber-100 text-[11px] h-7 px-2.5 font-bold rounded-lg"
                >
                  <Sparkles className="h-3 w-3 mr-1" />
                  Saran
                </Button>
              )}
              <Dialog open={showPinModal} onOpenChange={setShowPinModal}>
                <DialogTrigger 
                  render={
                    <Button 
                      variant="outline" 
                      size="sm" 
                      className="text-slate-600 border-slate-200 hover:bg-slate-50 text-[11px] h-7 px-2.5 font-bold rounded-lg"
                    />
                  }
                >
                  <KeyRound className="h-3 w-3 mr-1" />
                  PIN
                </DialogTrigger>
                <DialogContent className="sm:max-w-[425px]">
                  <DialogHeader>
                    <DialogTitle>Ubah PIN Akun</DialogTitle>
                  </DialogHeader>
                  <form onSubmit={handleChangePin} className="space-y-4 mt-4">
                    {pinMsg.text && (
                      <div className={`p-3 text-xs font-bold rounded-md ${pinMsg.type === 'error' ? 'bg-red-50 text-red-600 border border-red-200' : 'bg-green-50 text-green-700 border border-green-200'}`}>
                        {pinMsg.text}
                      </div>
                    )}
                    <div className="space-y-2">
                      <Label>PIN Lama (5 Angka)</Label>
                      <Input 
                        type="password" 
                        maxLength={5} 
                        inputMode="numeric"
                        value={oldPin}
                        onChange={(e) => setOldPin(e.target.value.replace(/\D/g, ''))}
                        className="text-center tracking-widest font-mono"
                        placeholder="•••••"
                      />
                    </div>
                    <div className="space-y-2">
                      <Label>PIN Baru (5 Angka)</Label>
                      <Input 
                        type="password" 
                        maxLength={5} 
                        inputMode="numeric"
                        value={newPin}
                        onChange={(e) => setNewPin(e.target.value.replace(/\D/g, ''))}
                        className="text-center tracking-widest font-mono border-amber-300 focus-visible:ring-amber-500"
                        placeholder="•••••"
                      />
                    </div>
                    <Button type="submit" disabled={pinLoading} className="w-full bg-amber-500 hover:bg-amber-600 text-white font-bold mt-2">
                      {pinLoading ? 'Menyimpan...' : 'Simpan PIN Baru'}
                    </Button>
                  </form>
                </DialogContent>
              </Dialog>

              <Button 
                variant="outline" 
                size="sm" 
                className="text-red-600 border-red-200 hover:bg-red-50 hover:text-red-700 text-[11px] h-7 px-2.5 font-bold rounded-lg"
                onClick={() => {
                  clearUserSessionStorage()
                  window.location.href = '/login'
                }}
              >
                Keluar
              </Button>
            </div>
          </div>

          {/* Saldo + Last Meal row */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-2.5 border-t border-amber-100">
            <div className="bg-amber-50/40 px-3 py-2 rounded-xl flex items-center justify-between border border-amber-100">
              <div>
                <span className="text-[10px] font-bold text-amber-700/70 uppercase tracking-wider block">Saldo Anda</span>
                {(activeProfile?.saldo ?? 0) < 0 ? (
                  <span className="text-sm font-black text-red-600">-Rp {Math.abs(activeProfile?.saldo ?? 0).toLocaleString('id-ID')}</span>
                ) : (
                  <span className="text-sm font-black text-emerald-600">Rp {(activeProfile?.saldo || 0).toLocaleString('id-ID')}</span>
                )}
              </div>
              <div className="flex gap-1.5">
                <Button 
                  variant="outline" 
                  size="sm"
                  className="h-7 text-[11px] px-2.5 bg-white text-slate-600 border-amber-200 hover:bg-amber-50 rounded-lg font-semibold"
                  onClick={openHistory}
                >
                  Riwayat
                </Button>
                <Button 
                  variant="outline" 
                  size="sm"
                  className="h-7 text-[11px] px-2.5 bg-amber-500 text-white border-amber-500 hover:bg-amber-600 hover:text-white rounded-lg font-bold"
                  onClick={() => window.location.href = '/topup'}
                >
                  Top Up
                </Button>
              </div>
            </div>

            {lastMeal && lastMeal.items.length > 0 ? (
              <div 
                className="bg-amber-50 px-3 py-2 rounded-xl border border-amber-200 cursor-pointer hover:bg-amber-100/80 transition-colors flex flex-col justify-center"
                onClick={handleReorder}
              >
                <span className="text-[10px] font-bold text-amber-700 uppercase tracking-wider block">↩ Ulangi Terakhir ({lastMeal.date})</span>
                <span className="text-xs font-bold text-amber-950 line-clamp-1 mt-0.5">
                  {lastMeal.items.map(i => i.kantin_menus?.nama || i.kantin_addons?.nama).join(', ')}
                </span>
              </div>
            ) : (
              <div className="bg-slate-50 px-3 py-2 rounded-xl border border-slate-100 flex flex-col justify-center">
                <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">Pesanan Terakhir</span>
                <span className="text-xs font-medium text-slate-400 italic mt-0.5">Belum ada riwayat pesanan</span>
              </div>
            )}
          </div>
        </div>

        {/* Banner Masa Revisi 5 Menit Pasca Disetujui Admin */}
        {hasActiveLatePermit && (
          <div className="bg-gradient-to-r from-amber-50 via-yellow-50 to-white border-2 border-amber-300 rounded-xl px-4 py-3 shadow-xs flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="text-xs md:text-sm font-black text-amber-900">
                ✏️ Masa Revisi / Ganti Pesanan Aktif (5 Menit)!
              </p>
              <p className="text-[11px] mt-0.5 text-amber-800">
                Salah pilih menu? Kamu boleh hapus pesanan telat (selama belum dicentang Mas Yana) &amp; pesan penggantinya sebelum timer habis.
              </p>
            </div>
            <div className="bg-white px-3 py-1 rounded-full text-xs font-black tabular-nums shadow-2xs border border-amber-300 text-amber-800">
              ⏳ {formatCountdown(latePermitRemainingSec)}
            </div>
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 sticky top-12 md:top-14 z-20 bg-white/95 backdrop-blur-sm p-2.5 rounded-xl border border-amber-200 shadow-xs">
          {/* Menu Utama */}
          <div className="flex items-center gap-2 bg-amber-50/70 border border-amber-200 rounded-lg px-3 py-2">
            <span className="text-xs font-black text-amber-700 shrink-0">🍽</span>
            <Select value={effectiveGroup} onValueChange={(val) => val && setSelectedGroup(val)}>
              <SelectTrigger className={`w-full h-7 border-0 bg-transparent text-xs md:text-sm font-bold p-0 shadow-none focus:ring-0 gap-1 ${selectedGroupClosed ? 'text-slate-500' : 'text-amber-950'}`}>
                <SelectValue placeholder="Pilih Toko / Menu Utama..." />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="none" className="text-slate-400 text-xs italic">-- Sembunyikan --</SelectItem>
                {menuGroupsInfo.map(({ name, isClosed, isCutoffOnly }) => (
                  <SelectItem
                    key={name}
                    value={name}
                    className={`font-semibold text-xs ${isClosed ? 'text-slate-400 italic' : 'text-amber-950'}`}
                  >
                    {isClosed ? `${name} (Tutup)` : isCutoffOnly ? `${name} (Lewat Jam)` : name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {/* Add-On — Gold & White palette */}
          <div className="flex items-center gap-2 bg-white border border-amber-200 rounded-lg px-3 py-2">
            <span className="text-xs font-black text-amber-600 shrink-0">☕</span>
            <Select value={selectedAddonCategory} onValueChange={(val) => val && setSelectedAddonCategory(val)}>
              <SelectTrigger className="w-full h-7 border-0 bg-transparent text-xs md:text-sm font-bold text-amber-900 p-0 shadow-none focus:ring-0 gap-1">
                <SelectValue placeholder="Pilih Add-On / Minuman..." />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="none" className="text-slate-400 text-xs italic">-- Sembunyikan --</SelectItem>
                {addonCategories.map(cat => (
                  <SelectItem key={cat} value={cat} className="font-semibold text-xs text-amber-950">{cat}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>

        {/* Menu Items Grid */}
        {effectiveGroup && effectiveGroup !== 'none' && (() => {
          const groupSoonClosingSec =
            nowMs > 0
              ? currentGroupMenus
                  .filter(m => m.is_active !== false && !m.is_habis)
                  .map(m => getSecondsUntilCutoff(m.jam_tutup, jakartaClock.totalSeconds))
                  .filter((s): s is number => s !== null && s > 0 && s <= PRE_CUTOFF_WARNING_SECONDS)
                  .sort((a, b) => a - b)[0] ?? null
              : null

          return (
          <div className="bg-white rounded-xl border border-amber-200 overflow-hidden shadow-xs">
            <div className="px-4 py-3 bg-gradient-to-r from-amber-50 to-white border-b border-amber-200 flex items-center justify-between gap-2 flex-wrap">
              <div className="font-black text-amber-900 text-sm md:text-base">
                Makanan Utama: {effectiveGroup}
              </div>
              <div className="flex items-center gap-1.5">
                {groupSoonClosingSec !== null && !selectedGroupClosed && (
                  <span className="text-[10px] bg-amber-100 text-amber-900 border border-amber-300 px-2 py-0.5 rounded-full font-bold tabular-nums animate-pulse">
                    ⏳ Tutup {formatCountdown(groupSoonClosingSec)} lagi
                  </span>
                )}
                {selectedGroupClosed && (
                  <span className="text-[10px] bg-red-100 text-red-700 px-2 py-0.5 rounded-full font-bold uppercase">
                    Sedang Tutup
                  </span>
                )}
              </div>
            </div>
            <div className="p-3.5 md:p-4">
              {currentGroupMenus.length === 0 ? (
                <p className="p-6 text-center text-xs text-slate-500">Tidak ada menu di kelompok ini.</p>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
                  {currentGroupMenus.map(menu => {
                    // @ts-ignore
                    const isHabis = menu.is_habis === true
                    const closedReason = getMenuClosedReason(menu, jakartaClock.timeStr, {
                      hasLatePermit: canRequestCutoffItems,
                    })
                    const isTutup = closedReason !== null
                    const isLocked = isHabis || isTutup
                    const isChecked = checkedItems.includes(menu.id)
                    const isPastCutoff =
                      menu.is_active !== false &&
                      !!menu.jam_tutup &&
                      jakartaClock.timeStr >= menu.jam_tutup.substring(0, 5)
                    const secUntilCutoff =
                      nowMs > 0 && menu.is_active !== false && !isHabis
                        ? getSecondsUntilCutoff(menu.jam_tutup, jakartaClock.totalSeconds)
                        : null
                    const isClosingSoon =
                      secUntilCutoff !== null && secUntilCutoff > 0 && secUntilCutoff <= PRE_CUTOFF_WARNING_SECONDS
                    
                    return (
                      <div
                        key={menu.id}
                        className={`rounded-xl border p-3.5 transition-all ${
                          isChecked
                            ? 'border-amber-400 bg-amber-50/70 ring-1 ring-amber-300/60 shadow-xs'
                            : isLocked
                              ? 'border-slate-200 bg-slate-50/70'
                              : isPastCutoff && !hasActiveLatePermit
                                ? 'border-amber-200 bg-amber-50/20 hover:border-amber-400'
                                : 'border-amber-100 bg-white hover:border-amber-300 hover:bg-amber-50/20'
                        }`}
                      >
                        <div 
                          className={`flex items-center gap-3 ${isLocked ? 'opacity-55 grayscale cursor-not-allowed' : 'cursor-pointer'}`}
                          onClick={() => toggleItem(menu.id, isHabis, closedReason, menu.nama, menu.jam_tutup)}
                        >
                          <Checkbox 
                            checked={isChecked} 
                            className={`h-5 w-5 border-amber-400 data-[state=checked]:bg-amber-500 ${isLocked ? 'opacity-50 pointer-events-none' : ''} shrink-0`}
                            onCheckedChange={() => toggleItem(menu.id, isHabis, closedReason, menu.nama, menu.jam_tutup)}
                            onClick={e => e.stopPropagation()}
                            disabled={isLocked}
                          />
                          
                          {menu.foto_url ? (
                            <img src={menu.foto_url} alt={menu.nama} className="w-12 h-12 md:w-14 md:h-14 object-cover rounded-lg border border-amber-100 bg-white shrink-0" />
                          ) : (
                            <div className="w-12 h-12 md:w-14 md:h-14 bg-amber-50/70 text-amber-400 flex items-center justify-center rounded-lg border border-amber-100 shrink-0">
                              <ImageIcon className="h-5 w-5" />
                            </div>
                          )}

                          <div className="flex-1 min-w-0 space-y-1">
                            <div className="flex items-start justify-between gap-1.5">
                              <p className={`font-bold text-xs md:text-sm leading-snug line-clamp-2 ${isLocked ? 'line-through text-slate-500' : 'text-slate-800'}`}>
                                {menu.nama}
                              </p>
                              {isHabis && <span className="text-[9px] bg-slate-200 text-slate-600 px-1.5 py-0.5 rounded font-bold uppercase shrink-0">Habis</span>}
                              {isTutup && !isHabis && (
                                <span className="text-[9px] bg-red-100 text-red-700 px-1.5 py-0.5 rounded font-bold uppercase shrink-0">
                                  {closedReason === 'cutoff' && menu.jam_tutup ? `Tutup ${menu.jam_tutup.substring(0, 5)}` : 'Tutup'}
                                </span>
                              )}
                              {!isLocked && isPastCutoff && hasActiveLatePermit && (
                                <span className="text-[9px] bg-emerald-100 text-emerald-800 px-1.5 py-0.5 rounded font-bold shrink-0">
                                  🔓 Revisi 5m
                                </span>
                              )}
                              {!isLocked && isPastCutoff && !hasActiveLatePermit && (
                                <span className="text-[9px] bg-orange-100 text-orange-800 border border-orange-200 px-1.5 py-0.5 rounded font-bold shrink-0">
                                  Lewat Jam{menu.jam_tutup ? ` ${menu.jam_tutup.substring(0, 5)}` : ''}
                                </span>
                              )}
                              {!isLocked && !isPastCutoff && isClosingSoon && secUntilCutoff !== null && (
                                <span className="text-[9px] bg-amber-100 text-amber-900 border border-amber-300 px-1.5 py-0.5 rounded font-bold tabular-nums shrink-0">
                                  ⏳ {formatCountdown(secUntilCutoff)}
                                </span>
                              )}
                            </div>
                            <p className="text-xs md:text-sm text-amber-700 font-black">Rp {menu.harga.toLocaleString('id-ID')}</p>
                          </div>
                        </div>
                        
                        {/* Per-Item Note — roomy padding & height */}
                        {isChecked && (
                          <div className="mt-3 pt-2.5 border-t border-amber-200/70">
                            <Input 
                              placeholder="Keterangan... cth: pedas, tambah kuah" 
                              value={itemNotes[menu.id] || ''}
                              onChange={e => setItemNotes(prev => ({...prev, [menu.id]: e.target.value}))}
                              className="h-9 text-xs px-3 bg-white border-amber-300 focus-visible:ring-amber-500 rounded-lg"
                            />
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          </div>
          )
        })()}

        {/* Addons Items Grid — Gold & White palette */}
        {selectedAddonCategory && selectedAddonCategory !== 'none' && (
          <div className="bg-white rounded-xl border border-amber-200 overflow-hidden shadow-xs">
            <div className="px-4 py-3 bg-gradient-to-r from-amber-50/70 to-white border-b border-amber-200 font-black text-amber-900 text-sm md:text-base">
              Add-On: {selectedAddonCategory}
            </div>
            <div className="p-3.5 md:p-4">
              {activeAddons.filter(a => (a.kategori || 'Lainnya') === selectedAddonCategory).length === 0 ? (
                <p className="p-6 text-center text-xs text-slate-500">Tidak ada add-on.</p>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                  {activeAddons.filter(a => (a.kategori || 'Lainnya') === selectedAddonCategory).map(addon => {
                    // @ts-ignore
                    const isHabis = addon.is_habis === true
                    const isChecked = checkedItems.includes(addon.id)
                    
                    return (
                      <div
                        key={addon.id}
                        className={`rounded-xl border p-3.5 transition-all ${
                          isChecked
                            ? 'border-amber-400 bg-amber-50/70 ring-1 ring-amber-300/60 shadow-xs'
                            : 'border-amber-100 bg-white hover:border-amber-300 hover:bg-amber-50/20'
                        }`}
                      >
                        <div 
                          className={`flex items-center gap-3 ${isHabis ? 'opacity-50 grayscale cursor-not-allowed' : 'cursor-pointer'}`}
                          onClick={() => toggleItem(addon.id, isHabis, null, addon.nama)}
                        >
                          <Checkbox 
                            checked={isChecked} 
                            className={`h-5 w-5 border-amber-400 data-[state=checked]:bg-amber-500 ${isHabis ? 'opacity-50 pointer-events-none' : ''} shrink-0`}
                            onCheckedChange={() => toggleItem(addon.id, isHabis, null, addon.nama)}
                            onClick={e => e.stopPropagation()}
                            disabled={isHabis}
                          />
                          
                          <div className="flex-1 min-w-0 space-y-0.5">
                            <div className="flex items-start justify-between gap-1.5">
                              <p className={`font-bold text-xs md:text-sm leading-snug ${isHabis ? 'line-through text-slate-500' : 'text-slate-800'}`}>
                                {addon.nama}
                              </p>
                              {isHabis && <span className="text-[9px] bg-slate-200 text-slate-600 px-1.5 py-0.5 rounded font-bold uppercase shrink-0">Habis</span>}
                            </div>
                            <p className="text-xs md:text-sm text-amber-700 font-black">Rp {addon.harga.toLocaleString('id-ID')}</p>
                          </div>
                        </div>
                        
                        {/* Per-Item Note */}
                        {isChecked && (
                          <div className="mt-3 pt-2.5 border-t border-amber-200/70">
                            <Input 
                              placeholder="Keterangan... cth: es sedikit, manis" 
                              value={itemNotes[addon.id] || ''}
                              onChange={e => setItemNotes(prev => ({...prev, [addon.id]: e.target.value}))}
                              className="h-9 text-xs px-3 bg-white border-amber-300 focus-visible:ring-amber-500 rounded-lg"
                            />
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* RIGHT / MOBILE STICKY CART */}
      <div className="lg:col-span-4 lg:sticky lg:top-20 space-y-3">
        
        <div className="fixed bottom-0 left-0 right-0 lg:static lg:bottom-auto z-50">
          <Card className="border-amber-200 shadow-[0_-6px_16px_rgba(0,0,0,0.12)] rounded-none lg:rounded-xl lg:shadow-sm overflow-hidden">
            {/* Cart header bar */}
            <div className="bg-amber-500 px-4 py-2.5 md:py-3 text-white flex justify-between items-center">
              <div className="flex items-center gap-2 font-bold text-xs md:text-sm">
                <ShoppingBag className="h-4 w-4" />
                <span>Keranjang {checkedItems.length > 0 && `(${checkedItems.length})`}</span>
              </div>
              <div className="text-sm md:text-base font-black">
                Rp {totalPrice.toLocaleString('id-ID')}
              </div>
            </div>

            <div className="px-4 py-3 bg-white">
              {checkedItems.length > 0 ? (
                <div className="mb-3 max-h-[75px] md:max-h-[160px] overflow-y-auto space-y-1.5 border-b border-amber-100 pb-2.5 pr-1">
                  {checkedItems.map(id => {
                    const item = menus.find(m => m.id === id) || addons.find(a => a.id === id)
                    if (!item) return null
                    return (
                      <div key={id} className="flex justify-between items-start text-xs">
                        <div className="flex-1 pr-2">
                          <p className="font-bold text-slate-700 leading-tight">{item.nama}</p>
                          {itemNotes[id] && <p className="text-[10px] text-amber-700 italic mt-0.5">"{itemNotes[id]}"</p>}
                        </div>
                        <div className="font-bold text-amber-700 shrink-0 tabular-nums">
                          {item.harga.toLocaleString('id-ID')}
                        </div>
                      </div>
                    )
                  })}
                </div>
              ) : (
                <p className="text-xs text-slate-400 mb-3 text-center py-1">
                  Belum ada menu dipilih.
                </p>
              )}

              <div className="flex gap-2">
                <Button 
                  onClick={handleOrder}
                  disabled={checkedItems.length === 0 || isSubmitting}
                  className="flex-1 h-10 font-bold text-xs md:text-sm bg-amber-500 hover:bg-amber-600 text-white rounded-lg"
                >
                  {isSubmitting ? 'Proses...' : 'Pesan Sekarang'}
                </Button>

                <Dialog>
                  <DialogTrigger 
                    render={
                      <Button variant="outline" className="h-10 border-amber-200 text-amber-800 bg-amber-50/70 hover:bg-amber-100 font-bold text-xs px-3 rounded-lg" />
                    }
                  >
                    <ShoppingBag className="w-3.5 h-3.5 mr-1.5" />
                    Saya ({myOrders.length})
                  </DialogTrigger>
                  <DialogContent className="sm:max-w-md max-h-[85vh] overflow-y-auto">
                  <DialogHeader>
                    <DialogTitle>Pesanan Saya Hari Ini</DialogTitle>
                  </DialogHeader>
                  <div className="mt-4">
                    <Table>
                      <TableHeader>
                        <TableRow className="bg-slate-50 hover:bg-slate-50">
                          <TableHead className="text-xs font-bold text-slate-500 h-8">MENU</TableHead>
                          <TableHead className="text-right text-xs font-bold text-slate-500 h-8">HARGA</TableHead>
                          <TableHead className="w-[40px] h-8"></TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {myOrders.length === 0 ? (
                          <TableRow>
                            <TableCell colSpan={3} className="text-center text-xs text-slate-400 py-6">
                              Belum ada pesanan hari ini.
                            </TableCell>
                          </TableRow>
                        ) : (
                          myOrders.map(order => (
                            <TableRow key={order.id} className="hover:bg-slate-50/50">
                              <TableCell className="py-2 px-2">
                                <div className="text-xs font-semibold text-slate-800 leading-tight flex flex-col gap-0.5">
                                  <span>{order.kantin_menus?.nama || order.kantin_addons?.nama || 'Item'}</span>
                                  {order.status === 'selesai' && <span className="w-fit text-[9px] bg-green-100 text-green-700 px-1.5 py-0.5 rounded font-bold uppercase">Selesai</span>}
                                  {order.status === 'dibatalkan' && <span className="w-fit text-[9px] bg-red-100 text-red-700 px-1.5 py-0.5 rounded font-bold uppercase">Batal</span>}
                                  {order.status === 'ditolak' && <span className="w-fit text-[9px] bg-red-100 text-red-700 px-1.5 py-0.5 rounded font-bold uppercase">Ditolak (Saldo Kembali)</span>}
                                  {order.status === 'menunggu_izin' && <span className="w-fit text-[9px] bg-amber-100 text-amber-800 px-1.5 py-0.5 rounded font-bold uppercase">⏳ Menunggu Izin</span>}
                                  {order.status === 'pending' && order.is_recap_checked && <span className="w-fit text-[9px] bg-green-100 text-green-700 px-1.5 py-0.5 rounded font-bold uppercase">Sudah Dibeli</span>}
                                  {order.status === 'pending' && !order.is_recap_checked && <span className="w-fit text-[9px] bg-slate-100 text-slate-500 px-1.5 py-0.5 rounded font-bold uppercase">Menunggu</span>}
                                </div>
                                {(order.deskripsi_pesanan || order.deskripsi_addon) && (
                                  <div className="text-[10px] text-slate-500 mt-0.5 italic">"{order.deskripsi_pesanan || order.deskripsi_addon}"</div>
                                )}
                                {order.late_reason && (
                                  <div className="text-[10px] text-amber-700 mt-0.5 italic">Alasan: {order.late_reason}</div>
                                )}
                                {order.admin_note && (
                                  <div className="text-[10px] text-red-600 font-bold mt-1 bg-red-50 p-1 rounded italic border border-red-100">
                                    Admin: {order.admin_note}
                                  </div>
                                )}
                              </TableCell>
                              <TableCell className="text-right py-2 px-2 align-top pt-2">
                                <div className="text-xs font-bold text-yellow-700 whitespace-nowrap tabular-nums">
                                  {((order.harga || 0) + (order.harga_addon || 0)).toLocaleString('id-ID')}
                                </div>
                              </TableCell>
                              <TableCell className="py-2 pr-1 text-right align-top">
                                {((order.status === 'pending' && !order.is_recap_checked) || order.status === 'menunggu_izin') && (
                                  <Button 
                                    variant="ghost" 
                                    size="icon" 
                                    className="h-7 w-7 text-slate-400 hover:text-red-500 hover:bg-red-50"
                                    onClick={() => handleDelete(order.id)}
                                    title="Batalkan"
                                  >
                                    <Trash2 className="h-3.5 w-3.5" />
                                  </Button>
                                )}
                              </TableCell>
                            </TableRow>
                          ))
                        )}
                      </TableBody>
                    </Table>
                  </div>
                </DialogContent>
              </Dialog>
            </div>
          </div>
        </Card>
        </div>
      </div>

      {/* History Dialog */}
      <Dialog open={historyOpen} onOpenChange={setHistoryOpen}>
        <DialogContent className="sm:max-w-[425px] max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Riwayat Transaksi</DialogTitle>
            <DialogDescription>
              Menampilkan 20 transaksi terakhir Anda.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 mt-2">
            {historyTx.length === 0 ? (
              <p className="text-center text-sm text-slate-500 py-8">Belum ada riwayat transaksi.</p>
            ) : (
              historyTx.map(tx => (
                <div key={tx.id} className="flex justify-between items-center p-3 border rounded-lg bg-slate-50">
                  <div>
                    <p className="text-sm font-semibold text-slate-800">{tx.keterangan || 'Transaksi'}</p>
                    <p className="text-xs text-slate-500">{new Date(tx.created_at).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' })}</p>
                  </div>
                  <div className={`text-sm font-bold ${tx.tipe === 'pemasukan' ? 'text-green-600' : 'text-red-600'}`}>
                    {tx.tipe === 'pemasukan' ? '+' : '-'} Rp {tx.jumlah.toLocaleString('id-ID')}
                  </div>
                </div>
              ))
            )}
          </div>
        </DialogContent>
      </Dialog>

      {/* Saran Awal Modal saat Login (Opsi A: Pesanan Terakhir, B: Top 5 Kombinasi, C: Abaikan Besar) */}
      <Dialog open={showSuggestions} onOpenChange={setShowSuggestions}>
        <DialogContent className="sm:max-w-lg w-[94vw] max-h-[88vh] overflow-y-auto rounded-2xl border-2 border-amber-200 bg-white p-4 sm:p-6">
          <DialogHeader className="space-y-2 text-left">
            <div className="inline-flex items-center gap-1.5 text-[11px] font-extrabold uppercase tracking-wider text-amber-700 bg-amber-50 border border-amber-200 px-2.5 py-1 rounded-full w-fit">
              <Sparkles className="h-3.5 w-3.5 text-amber-500" />
              Saran Menu Untukmu
            </div>
            <DialogTitle className="text-base sm:text-lg font-black text-amber-950">
              {welcomeData.timeGreeting}, {activeProfile?.nama}! ✨
            </DialogTitle>
            <DialogDescription className="text-xs sm:text-sm text-amber-800/90 leading-relaxed">
              {welcomeData.sweetRemark}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 mt-2">
            {/* OPSI A: PESANAN TERAKHIR */}
            {lastMeal && lastMeal.items.length > 0 && (
              <div className="rounded-xl border-2 border-amber-300 bg-gradient-to-br from-amber-50 via-yellow-50/60 to-white p-3.5 sm:p-4 space-y-2.5 shadow-xs">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-xs font-black text-amber-900 uppercase tracking-wide flex-wrap">
                    <Clock className="h-3.5 w-3.5 text-amber-600" />
                    <span>A. Pesanan Terakhir</span>
                    {lastMeal.hasSoldOut && (
                      <span className="text-[10px] font-bold text-slate-500 bg-slate-100 px-1.5 py-0.5 rounded normal-case">
                        Ada item habis
                      </span>
                    )}
                    {lastMeal.hasClosed && !lastMeal.hasSoldOut && (
                      <span className="text-[10px] font-bold text-red-600 bg-red-50 px-1.5 py-0.5 rounded normal-case">
                        Ada menu tutup
                      </span>
                    )}
                  </div>
                  <span className="text-[11px] font-semibold text-amber-700 bg-white border border-amber-200 px-2 py-0.5 rounded-full shrink-0">
                    {lastMeal.date}
                  </span>
                </div>
                <div className="space-y-1 text-xs text-slate-700">
                  {lastMeal.items.map((item, idx) => {
                    const name = item.kantin_menus?.nama || item.kantin_addons?.nama || 'Menu'
                    const note = item.deskripsi_pesanan || item.deskripsi_addon
                    return (
                      <div key={idx} className="flex items-start justify-between gap-2">
                        <span>
                          • <strong className="text-slate-900">{name}</strong>
                          {note && <span className="text-amber-700 italic"> ({note})</span>}
                        </span>
                      </div>
                    )
                  })}
                </div>
                <div className="pt-1 flex justify-end">
                  <Button
                    type="button"
                    disabled={isSubmitting}
                    onClick={handleReorder}
                    className="w-full sm:w-auto h-9 px-4 bg-amber-500 hover:bg-amber-600 text-white font-bold text-xs rounded-lg shadow-xs"
                  >
                    <RotateCcw className="h-3.5 w-3.5 mr-1.5" />
                    Pesan Lagi Pesanan Terakhir
                  </Button>
                </div>
              </div>
            )}

            {/* OPSI B: TOP 5 KOMBINASI SERING DIBELI */}
            {topCombos.length > 0 && (
              <div className="space-y-2.5">
                <div className="flex items-center gap-1.5 text-xs font-black text-amber-900 uppercase tracking-wide px-0.5">
                  <Sparkles className="h-3.5 w-3.5 text-amber-500" />
                  <span>B. Top {topCombos.length} Kombinasi Favoritmu</span>
                </div>
                <div className="space-y-2.5">
                  {topCombos.map((combo, idx) => (
                    <div
                      key={combo.signature}
                      className="rounded-xl border border-amber-200 bg-white hover:border-amber-300 p-3.5 transition-colors shadow-2xs space-y-2"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5">
                          <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-amber-100 text-amber-800 text-[11px] font-black">
                            #{idx + 1}
                          </span>
                          <span className="text-[11px] font-bold text-amber-700 bg-amber-50 border border-amber-200 px-2 py-0.5 rounded-full">
                            {combo.count}x dipesan
                          </span>
                          {combo.hasSoldOut && (
                            <span className="text-[10px] font-bold text-slate-500 bg-slate-100 px-1.5 py-0.5 rounded">
                              Ada item habis
                            </span>
                          )}
                          {combo.hasClosed && !combo.hasSoldOut && (
                            <span className="text-[10px] font-bold text-red-600 bg-red-50 px-1.5 py-0.5 rounded">
                              Ada menu tutup
                            </span>
                          )}
                        </div>
                        <span className="text-xs font-black text-amber-700 tabular-nums">
                          Rp {combo.totalLivePrice.toLocaleString('id-ID')}
                        </span>
                      </div>

                      <div className="flex flex-wrap gap-1.5">
                        {combo.items.map((entry, itemIdx) => (
                          <span
                            key={itemIdx}
                            className="inline-flex items-center text-[11px] font-semibold bg-amber-50/70 text-slate-800 border border-amber-100 px-2.5 py-1 rounded-lg"
                          >
                            {entry.nama}
                            {(entry.note || entry.addonNote) && (
                              <span className="text-amber-700 italic ml-1">
                                ({entry.note || entry.addonNote})
                              </span>
                            )}
                          </span>
                        ))}
                      </div>

                      <div className="pt-1 flex justify-end">
                        <Button
                          type="button"
                          size="sm"
                          disabled={isSubmitting || combo.hasSoldOut}
                          onClick={() => handleOrderCombo(combo, idx)}
                          className="w-full sm:w-auto h-8 px-3.5 bg-amber-500 hover:bg-amber-600 text-white font-bold text-xs rounded-lg"
                        >
                          <RotateCcw className="h-3 w-3 mr-1.5" />
                          Pesan Lagi
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* OPSI C: ABAIKAN (TOMBOL BESAR DENGAN PADDING BESAR) */}
            <div className="pt-2 border-t border-amber-100">
              <Button
                type="button"
                variant="outline"
                onClick={() => setShowSuggestions(false)}
                className="w-full h-auto py-5 sm:py-6 px-6 text-sm sm:text-base font-extrabold text-amber-900 bg-white hover:bg-amber-50 border-2 border-amber-300 rounded-xl shadow-xs transition-all"
              >
                Abaikan &amp; Pilih Menu Lain
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      <ClosedMenuDialog
        target={closedDialogTarget}
        onClose={() => setClosedDialogTarget(null)}
        lateFeatureEnabled={lateFeatureEnabled}
      />

      <LateRequestDialog
        open={!!pendingLateSubmission}
        items={pendingLateSubmission?.previewItems || []}
        totalPrice={pendingLateSubmission?.totalPrice || 0}
        userSaldo={pendingLateSubmission?.userSaldo ?? activeProfile?.saldo ?? 0}
        isSubmitting={isSubmitting}
        onCancel={() => setPendingLateSubmission(null)}
        onSubmit={handleConfirmLateSubmission}
      />
    </div>
    </div>
  )
}
