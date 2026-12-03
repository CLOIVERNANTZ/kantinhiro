'use client'

import { useState } from 'react'
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { supabase } from '@/lib/supabase'
import { useMemo, useEffect, useRef } from 'react'
import { useRouter } from 'next/navigation'
import { AlertCircle, Search, ShoppingBag } from 'lucide-react'
import { useAppDialog } from '@/components/AppDialogProvider'
import {
  PRE_CUTOFF_WARNING_SECONDS,
  buildLateOrderRequestWaUrl,
  clearUserSessionStorage,
  fetchLiveSaldoAndValidate,
  findProfileFromSession,
  formatCountdown,
  getJakartaClock,
  getJakartaDateTime,
  getLatePermitRemainingSeconds,
  getMenuClosedReason,
  getSecondsUntilCutoff,
  handleFailedSaldoCheck,
  handleOrderError,
  KantinProfile,
  OrderItemPayload,
  showLateRejectionAlert,
  submitOrderBatch,
} from '@/lib/orderClient'
import ClosedMenuDialog, { ClosedMenuDialogTarget } from '@/components/ClosedMenuDialog'
import LateRequestDialog, { LateRequestPreviewItem } from '@/components/LateRequestDialog'

export default function MenuList({
  menus,
  addons,
  profiles,
  orders,
  initialLateFeatureEnabled = true,
}: {
  menus: any[]
  addons: any[]
  profiles: any[]
  orders: any[]
  initialLateFeatureEnabled?: boolean
}) {
  const { showAlert, showConfirm } = useAppDialog()
  const router = useRouter()
  const [localAddedOrders, setLocalAddedOrders] = useState<any[]>([])
  const [selectedMenu, setSelectedMenu] = useState<any>(null)
  const [isOpen, setIsOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [lateFeatureEnabled, setLateFeatureEnabled] = useState(initialLateFeatureEnabled)
  const [nowMs, setNowMs] = useState<number>(0)
  const [closedDialogTarget, setClosedDialogTarget] = useState<ClosedMenuDialogTarget | null>(null)
  const [pendingLateSubmission, setPendingLateSubmission] = useState<{
    payloads: OrderItemPayload[]
    previewItems: LateRequestPreviewItem[]
    totalPrice: number
    userSaldo: number
    resetModalOnSuccess: boolean
  } | null>(null)
  const notifiedRejectionIdsRef = useRef<Set<string>>(new Set())
  const showAlertRef = useRef(showAlert)
  useEffect(() => {
    showAlertRef.current = showAlert
  }, [showAlert])

  const orderList = useMemo(() => {
    const existingIds = new Set(orders.map(o => o.id))
    return [...localAddedOrders.filter(o => !existingIds.has(o.id)), ...orders]
  }, [localAddedOrders, orders])

  const addonsByCategory = useMemo(() => {
    const grouped: Record<string, any[]> = {}
    addons.forEach(a => {
      if (a.is_active === false) return
      const cat = a.kategori || 'Lainnya'
      if (!cat.startsWith('Warteg')) {
        if (!grouped[cat]) grouped[cat] = []
        grouped[cat].push(a)
      }
    })
    return grouped
  }, [addons])

  const wartegItemsByCategory = useMemo(() => {
    const grouped: Record<string, any[]> = {}
    addons.forEach(a => {
      if (a.is_active === false) return
      const cat = a.kategori || ''
      if (cat.startsWith('Warteg')) {
        if (!grouped[cat]) grouped[cat] = []
        grouped[cat].push(a)
      }
    })
    return grouped
  }, [addons])
  
  // Form State
  const [profileName, setProfileName] = useState('')
  const [profileDivisi, setProfileDivisi] = useState('')
  const [activeProfile, setActiveProfile] = useState<KantinProfile | null>(null)
  const [authChecking, setAuthChecking] = useState(true)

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
    if (!savedName || !loginTime || (Date.now() - parseInt(loginTime)) > 3600000) {
      clearUserSessionStorage()
      window.location.href = '/login'
      return
    }
    
    // Prefer profile_id lookup, fallback to nama
    const profile = findProfileFromSession(profiles)
    if (profile && profile.status !== 'inactive') {
      setActiveProfile(profile)
      setProfileName(profile.nama)
      setProfileDivisi(profile.divisi || '')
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
      .channel(`menu_profile_permit_${pid}`)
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
                      typeof (updated as KantinProfile).late_grace_locked === 'boolean'
                        ? (updated as KantinProfile).late_grace_locked
                        : prev.late_grace_locked,
                    status: updated.status !== undefined ? updated.status : prev.status,
                  }
                : prev
            )
          }
        }
      )
      .subscribe()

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
      supabase.rpc('mark_late_rejections_seen', { p_profile_id: pid }).then(() => {})
    }

    const ordersChannel = supabase
      .channel(`menu_orders_sync_${pid}`)
      .on(
        'postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'kantin_orders', filter: `profile_id=eq.${pid}` },
        (payload) => {
          const updated = payload.new as {
            id?: string
            status?: string
            is_rejection_seen?: boolean
            menu_id?: string | null
            addon_id?: string | null
            harga?: number
            harga_addon?: number | null
          } | null
          if (!updated?.id) return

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
      .subscribe()

    const settingsChannel = supabase
      .channel(`late_feature_setting_menu_${pid}`)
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

  useEffect(() => {
    if (!activeProfile?.id) return
    const pid = activeProfile.id
    const unseenRejected = orderList.filter(
      o => o.profile_id === pid && o.status === 'ditolak' && !o.is_rejection_seen && !notifiedRejectionIdsRef.current.has(o.id)
    )
    if (unseenRejected.length === 0) return

    unseenRejected.forEach(r => notifiedRejectionIdsRef.current.add(r.id))
    const timer = setTimeout(() => {
      const names = unseenRejected.map(r => r.kantin_menus?.nama || r.kantin_addons?.nama || 'Pesanan')
      const refundTotal = unseenRejected.reduce((sum, r) => sum + Number(r.harga || 0) + Number(r.harga_addon || 0), 0)
      showLateRejectionAlert(showAlertRef.current, names, refundTotal)
      supabase.rpc('mark_late_rejections_seen', { p_profile_id: pid }).then(() => {})
    }, 150)

    return () => clearTimeout(timer)
  }, [activeProfile?.id, orderList])

  const latePermitRemainingSec =
    nowMs > 0 && lateFeatureEnabled
      ? getLatePermitRemainingSeconds(activeProfile?.late_access_until, nowMs)
      : 0
  const hasActiveLatePermit = latePermitRemainingSec > 0 && Boolean(activeProfile?.late_grace_locked)
  const canRequestCutoffItems = lateFeatureEnabled || hasActiveLatePermit
  const jakartaClock = useMemo(
    () => (nowMs > 0 ? getJakartaClock(nowMs) : getJakartaClock()),
    [nowMs]
  )


  
  const [customDesc, setCustomDesc] = useState('') // For standar
  const [wartegNasi, setWartegNasi] = useState('')
  const [wartegLauk, setWartegLauk] = useState('')
  const [wartegSayur, setWartegSayur] = useState('')
  const [selectedWartegItemIds, setSelectedWartegItemIds] = useState<string[]>([])
  
  const [selectedAddon, setSelectedAddon] = useState<string>('none')
  const [addonDesc, setAddonDesc] = useState('')
  const [pin, setPin] = useState('')

  const finalizeMenuOrder = async (
    payloads: OrderItemPayload[],
    resetModalOnSuccess: boolean,
    lateReason?: string,
    previewItems?: LateRequestPreviewItem[]
  ) => {
    const p_id = activeProfile?.id
    if (!p_id) return

    const totalPrice = payloads.reduce((sum, item) => sum + item.p_harga + item.p_harga_addon, 0)
    const { orderIds, newSaldo, orderStatus, usedRevision, lateAccessUntil, lateGraceLocked } =
      await submitOrderBatch(p_id, payloads, false, lateReason)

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

    if (orderIds.length > 0) {
      const { data: createdOrders } = await supabase
        .from('kantin_orders')
        .select(`*, kantin_profiles(nama), kantin_menus(nama, kode_unik, jam_tutup), kantin_addons(nama)`)
        .in('id', orderIds)
      if (createdOrders && createdOrders.length > 0) {
        setLocalAddedOrders(prev => [...createdOrders, ...prev])
      }
    }

    if (resetModalOnSuccess) {
      setIsOpen(false)
      setCustomDesc('')
      setWartegNasi('')
      setWartegLauk('')
      setWartegSayur('')
      setSelectedWartegItemIds([])
      setSelectedAddon('none')
      setAddonDesc('')
    }
    setPendingLateSubmission(null)
    router.refresh()
    window.dispatchEvent(new Event('kantin_user_updated'))

    if (orderStatus === 'menunggu_izin' && lateReason && previewItems) {
      const waUrl = buildLateOrderRequestWaUrl({
        userName: activeProfile.nama,
        items: previewItems,
        reason: lateReason,
        total: totalPrice,
      })
      window.open(waUrl, '_blank', 'noopener,noreferrer')
      showAlert({
        title: 'Pengajuan Pesanan Telat Terkirim! 🙏',
        message:
          'Pesananmu sudah masuk antrian atas Rekapan Mas Yana (saldo sudah terpotong).\n\n' +
          'Jika disetujui, pesanan langsung diproses + kamu dapat waktu revisi 5 menit. Jika ditolak, saldo kembali 100%.',
        type: 'success',
      })
      return
    }

    showAlert({
      title: 'Berhasil',
      message: usedRevision
        ? 'Pesanan revisi berhasil dibuat! Sisa waktu revisi 5 menit tetap berjalan.'
        : payloads.length > 1
          ? `${payloads.length} pesanan berhasil ditambahkan!`
          : 'Pesanan berhasil dibuat!',
      type: 'success',
    })
  }

  const handleConfirmLateSubmission = async (reason: string) => {
    if (!pendingLateSubmission || isSubmitting) return
    setIsSubmitting(true)
    try {
      await finalizeMenuOrder(
        pendingLateSubmission.payloads,
        pendingLateSubmission.resetModalOnSuccess,
        reason,
        pendingLateSubmission.previewItems
      )
    } catch (err: any) {
      await handleOrderError(err, { showAlert, showConfirm }, () => router.push('/topup'), 'Gagal mengajukan pesanan telat: ')
    } finally {
      setIsSubmitting(false)
    }
  }

  const handlePesan = async (e: React.FormEvent) => {
    e.preventDefault()
    if (isSubmitting) return

    if (!profileName) {
      showAlert({ title: "Perhatian", message: "Nama wajib diisi!", type: "warning" })
      return
    }

    const p_id = activeProfile?.id
    if (!p_id) {
      showAlert({ title: "Sesi Habis", message: "Sesi Anda tidak valid. Silakan login ulang.", type: "error" })
      window.location.href = '/login'
      return
    }

    const { dateStr, timeStr } = getJakartaDateTime()
    const revisionActiveNow =
      lateFeatureEnabled &&
      Boolean(activeProfile?.late_grace_locked) &&
      getLatePermitRemainingSeconds(activeProfile?.late_access_until) > 0

    if (selectedMenu.is_habis) {
      setIsOpen(false)
      showAlert({
        title: "Menu Habis",
        message: `Menu ${selectedMenu.nama} sedang habis hari ini.`,
        type: "warning"
      })
      return
    }

    if (selectedMenu.is_active === false) {
      setIsOpen(false)
      setClosedDialogTarget({ menuName: selectedMenu.nama, reason: 'inactive', jamTutup: selectedMenu.jam_tutup })
      return
    }

    const isPastCutoff = !!selectedMenu.jam_tutup && timeStr >= selectedMenu.jam_tutup.substring(0, 5)
    if (isPastCutoff && !revisionActiveNow && !lateFeatureEnabled) {
      setIsOpen(false)
      setClosedDialogTarget({ menuName: selectedMenu.nama, reason: 'cutoff', jamTutup: selectedMenu.jam_tutup })
      return
    }

    // 2. Format description based on menu type
    let finalDesc = customDesc
    if (selectedMenu?.tipe_form === 'warteg') {
      const parts = []
      if (wartegNasi) parts.push(`Nasi: ${wartegNasi}`)
      if (wartegLauk) parts.push(`Lauk: ${wartegLauk}`)
      if (wartegSayur) parts.push(`Sayur: ${wartegSayur}`)
      finalDesc = parts.join(', ') || 'Kombinasi Warteg'
    }

    // 3. Addon details
    let finalAddonId = null
    let addonPrice = 0
    let addonName = ''
    if (selectedAddon !== 'none') {
      const addonObj = addons.find(a => a.id === selectedAddon)
      if (addonObj) {
        finalAddonId = addonObj.id
        addonPrice = addonObj.harga
        addonName = addonObj.nama
      }
    }

    // 4. Format description for history
    let txKet = selectedMenu.nama || 'Pesanan'
    if (finalDesc) txKet += ` (${finalDesc})`
    if (finalAddonId) {
      txKet += ` + ${addonName}`
      if (addonDesc) txKet += ` (${addonDesc})`
    }

    setIsSubmitting(true)
    try {
      const actualOrderTotal = (selectedMenu.harga || 0) + addonPrice
      const saldoCheck = await fetchLiveSaldoAndValidate(p_id, Math.max(estimasiHarga, actualOrderTotal))
      if (!saldoCheck.ok) {
        setActiveProfile((prev) => prev ? { ...prev, saldo: saldoCheck.saldo } : prev)
        setIsOpen(false)
        await handleFailedSaldoCheck(saldoCheck, { showAlert, showConfirm }, () => router.push('/topup'))
        return
      }

      const itemPayload: OrderItemPayload = {
        p_menu_id: selectedMenu.id,
        p_addon_id: finalAddonId,
        p_deskripsi_pesanan: finalDesc,
        p_deskripsi_addon: addonDesc,
        p_harga: selectedMenu.harga,
        p_harga_addon: addonPrice,
        p_tanggal: dateStr,
        p_tx_ket: txKet
      }

      if (isPastCutoff && !revisionActiveNow) {
        const previewItems: LateRequestPreviewItem[] = [
          {
            nama: `${selectedMenu.nama}${finalAddonId ? ` + ${addonName}` : ''}`,
            note: [finalDesc, addonDesc].filter(Boolean).join(' • '),
            harga: actualOrderTotal,
            isLate: true,
            jamTutup: selectedMenu.jam_tutup,
          },
        ]
        setIsOpen(false)
        setPendingLateSubmission({
          payloads: [itemPayload],
          previewItems,
          totalPrice: actualOrderTotal,
          userSaldo: saldoCheck.saldo,
          resetModalOnSuccess: true,
        })
        return
      }

      await finalizeMenuOrder([itemPayload], true)
    } catch (err: any) {
      setIsOpen(false)
      await handleOrderError(err, { showAlert, showConfirm }, () => router.push('/topup'), 'Gagal membuat pesanan: ')
    } finally {
      setIsSubmitting(false)
    }
  }

  // Sinkronisasi otomatis dari checkbox ke input teks
  useEffect(() => {
    const nasi = selectedWartegItemIds.map(id => addons.find(a => a.id === id)).filter(a => a?.kategori === 'Warteg - Nasi').map(a => a?.nama).join(', ')
    const lauk = selectedWartegItemIds.map(id => addons.find(a => a.id === id)).filter(a => a?.kategori === 'Warteg - Lauk').map(a => a?.nama).join(', ')
    const sayur = selectedWartegItemIds.map(id => addons.find(a => a.id === id)).filter(a => a?.kategori === 'Warteg - Sayur').map(a => a?.nama).join(', ')
    
    setWartegNasi(nasi)
    setWartegLauk(lauk)
    setWartegSayur(sayur)
  }, [selectedWartegItemIds, addons])

  // Estimasi Harga untuk MenuList
  const estimasiHarga = useMemo(() => {
    const baseHarga = selectedMenu?.harga || 0
    let addonPrice = 0
    if (selectedAddon !== 'none') {
      addonPrice = addons.find(a => a.id === selectedAddon)?.harga || 0
    }
    
    let wartegPrice = 0
    if (selectedMenu?.tipe_form === 'warteg') {
      wartegPrice = selectedWartegItemIds.reduce((sum, id) => {
        const item = addons.find(a => a.id === id)
        return sum + (item?.harga || 0)
      }, 0)
    }
    return baseHarga + addonPrice + wartegPrice
  }, [selectedMenu, selectedAddon, selectedWartegItemIds, addons])

  const filteredMenus = useMemo(() => {
    if (!searchQuery.trim()) return menus
    const q = searchQuery.toLowerCase()
    return menus.filter(m => m.nama?.toLowerCase().includes(q) || m.kode_unik?.toLowerCase().includes(q))
  }, [menus, searchQuery])

  const groupedMenus = useMemo(() => {
    const groups: Record<string, any[]> = {}
    filteredMenus.forEach(menu => {
      let groupName = 'Menu Lainnya'
      const kCode = menu.kode_unik || ''
      if (kCode && kCode.includes('-')) {
        groupName = kCode.split('-')[0]
      }
      if (!groups[groupName]) {
        groups[groupName] = []
      }
      groups[groupName].push(menu)
    })
    return groups
  }, [filteredMenus])

  // Group all today's orders
  const groupedOrders = useMemo(() => {
    if (!orderList) return []
    const map = new Map<string, any[]>()
    orderList.forEach(o => {
      if (o.status === 'dibatalkan' || o.status === 'ditolak' || o.status === 'menunggu_izin') return
      const nama = o.kantin_profiles?.nama || o.nama_user || 'Unknown'
      if (!map.has(nama)) map.set(nama, [])
      map.get(nama)!.push(o)
    })
    return Array.from(map.entries()).sort((a, b) => a[0].localeCompare(b[0]))
  }, [orderList])

  const handleSamain = async (nama: string, userOrders: any[]) => {
    if (isSubmitting) return
    if (!activeProfile) {
      showAlert({ title: "Sesi Habis", message: "Silakan login terlebih dahulu.", type: "error" })
      return
    }

    const { dateStr, timeStr } = getJakartaDateTime()
    const revisionActiveNow =
      lateFeatureEnabled &&
      Boolean(activeProfile?.late_grace_locked) &&
      getLatePermitRemainingSeconds(activeProfile?.late_access_until) > 0
    const allowLateRequestNow = lateFeatureEnabled || revisionActiveNow

    let hasCutoffItem = false
    const previewItems: LateRequestPreviewItem[] = []

    for (const o of userOrders) {
      let itemIsLate = false
      let itemJamTutup: string | null = null
      let itemHarga = Number(o.harga || 0)

      if (o.menu_id) {
        const liveMenu = menus.find(m => m.id === o.menu_id)
        if (!liveMenu || liveMenu.is_active === false) {
          setClosedDialogTarget({ menuName: liveMenu?.nama || o.kantin_menus?.nama || 'Menu', reason: 'inactive' })
          return
        }
        if (liveMenu.is_habis) {
          showAlert({ title: 'Menu Habis', message: `Menu ${liveMenu.nama} sedang habis hari ini.`, type: 'warning' })
          return
        }
        const closedReason = getMenuClosedReason(liveMenu, timeStr)
        if (closedReason === 'cutoff') {
          if (!allowLateRequestNow) {
            setClosedDialogTarget({ menuName: liveMenu.nama, reason: 'cutoff', jamTutup: liveMenu.jam_tutup })
            return
          }
          itemIsLate = true
          itemJamTutup = liveMenu.jam_tutup
          hasCutoffItem = true
        }
        itemHarga = Number(liveMenu.harga || 0)
      }
      if (o.addon_id) {
        const liveAddon = addons.find(a => a.id === o.addon_id)
        if (!liveAddon || liveAddon.is_active === false) {
          setClosedDialogTarget({ menuName: o.kantin_addons?.nama || 'Add-On', reason: 'inactive' })
          return
        }
        if (liveAddon.is_habis) {
          showAlert({ title: 'Add-On Habis', message: `Add-On ${liveAddon.nama} sedang habis hari ini.`, type: 'warning' })
          return
        }
      }

      const itemAddonHarga = o.addon_id ? Number(o.harga_addon || 0) : 0
      const baseName = o.kantin_menus?.nama || o.kantin_addons?.nama || 'Item'
      const fullName = o.menu_id && o.addon_id && o.kantin_addons?.nama
        ? `${baseName} + ${o.kantin_addons.nama}`
        : baseName
      const noteParts = [o.deskripsi_pesanan, o.deskripsi_addon].filter(Boolean)

      previewItems.push({
        nama: fullName,
        note: noteParts.join(' • '),
        harga: (o.menu_id ? itemHarga : Number(o.harga || 0)) + itemAddonHarga,
        isLate: itemIsLate,
        jamTutup: itemJamTutup,
      })
    }

    setIsSubmitting(true)
    try {
      const items: OrderItemPayload[] = userOrders.map(o => {
        const txKetName = o.kantin_menus?.nama || o.kantin_addons?.nama || 'Item'
        const notes = o.deskripsi_pesanan || o.deskripsi_addon ? ` (${o.deskripsi_pesanan || o.deskripsi_addon})` : ''
        return {
          p_menu_id: o.menu_id || null,
          p_addon_id: o.addon_id || null,
          p_deskripsi_pesanan: o.deskripsi_pesanan || '',
          p_deskripsi_addon: o.deskripsi_addon || '',
          p_harga: o.harga || 0,
          p_harga_addon: o.harga_addon || 0,
          p_tanggal: o.tanggal || dateStr,
          p_tx_ket: txKetName + notes
        }
      })

      // Cek saldo live di DB sebelum konfirmasi: saldo akhir dikurang total pesanan tidak boleh minus (< 0)
      const totalSamainPrice = items.reduce((sum, item) => sum + item.p_harga + item.p_harga_addon, 0)
      const saldoCheck = await fetchLiveSaldoAndValidate(activeProfile.id, totalSamainPrice)
      if (!saldoCheck.ok) {
        setActiveProfile((prev) => prev ? { ...prev, saldo: saldoCheck.saldo } : prev)
        await handleFailedSaldoCheck(saldoCheck, { showAlert, showConfirm }, () => router.push('/topup'))
        return
      }

      if (hasCutoffItem && !revisionActiveNow) {
        setPendingLateSubmission({
          payloads: items,
          previewItems,
          totalPrice: totalSamainPrice,
          userSaldo: saldoCheck.saldo,
          resetModalOnSuccess: false,
        })
        return
      }

      const confirm = await showConfirm({
        title: "Samain Pesanan?",
        message: `Anda akan langsung memesan makanan yang sama persis dengan yang dipesan oleh ${nama}.\n\nLanjutkan pesanan?`
      })
      if (!confirm) return

      await finalizeMenuOrder(items, false)
    } catch (err: any) {
      await handleOrderError(err, { showAlert, showConfirm }, () => router.push('/topup'), 'Gagal menambahkan pesanan: ')
    } finally {
      setIsSubmitting(false)
    }
  }

  if (authChecking) {
    return <div className="min-h-[50vh] flex items-center justify-center">Memeriksa sesi...</div>
  }

  return (
    <div className="space-y-6">
      {hasActiveLatePermit && (
        <div className="bg-gradient-to-r from-amber-50 via-yellow-50 to-white border-2 border-amber-300 rounded-xl px-4 py-3 shadow-xs flex flex-wrap items-center justify-between gap-2">
          <div>
            <p className="text-xs md:text-sm font-black text-amber-900">
              ✏️ Masa Revisi Pesanan Telat Aktif (5 Menit)!
            </p>
            <p className="text-[11px] mt-0.5 text-amber-800">
              Salah pilih menu? Kamu bisa hapus pesanan telat di beranda (selama belum dicentang Admin) &amp; pesan pengganti langsung tanpa kirim alasan WA ulang.
            </p>
          </div>
          <div className="bg-white px-3 py-1 rounded-full text-xs font-black tabular-nums shadow-2xs border border-amber-300 text-amber-800">
            ⏳ {formatCountdown(latePermitRemainingSec)}
          </div>
        </div>
      )}

      {(activeProfile?.saldo ?? 0) < 0 && (
        <div className="bg-red-600 text-white p-3 rounded-lg shadow-md border-2 border-red-700 animate-pulse">
          <div className="flex items-start gap-2.5">
            <AlertCircle className="h-5 w-5 shrink-0 mt-0.5" />
            <div>
              <h3 className="font-black text-xs uppercase tracking-wider">PERINGATAN TUNGGAKAN!</h3>
              <p className="text-xs mt-0.5 font-medium">
                Saldo Anda minus <strong>Rp {Math.abs(activeProfile?.saldo ?? 0).toLocaleString('id-ID')}</strong>. Harap top up terlebih dahulu sebelum memesan kembali!
              </p>
              <a href="/topup" className="inline-block mt-1.5 bg-white text-red-700 px-2.5 py-0.5 text-[11px] font-bold rounded hover:bg-red-50">
                Top-Up ↗
              </a>
            </div>
          </div>
        </div>
      )}

      {groupedOrders.length > 0 && (
        <div className="bg-white rounded-xl px-3 py-3 md:px-5 md:py-4 shadow-sm border border-slate-200 relative overflow-hidden">
          <div className="absolute top-0 left-0 w-1 h-full bg-yellow-500"></div>
          <h2 className="font-black text-xs md:text-sm text-slate-800 mb-2.5 border-b border-slate-100 pb-2 flex items-center gap-2 pl-1">
            <ShoppingBag className="w-3.5 h-3.5 text-yellow-600" />
            Rekap Pesanan Hari Ini
          </h2>
          <div className="grid grid-cols-2 md:grid-cols-3 gap-x-6 gap-y-2">
            {groupedOrders.map(([nama, userOrders]) => (
               <div key={nama} className="text-sm flex flex-col justify-start pb-2 border-b border-slate-50 last:border-0">
                 <div className="flex items-center gap-1.5 mb-1">
                   <span className="font-bold text-slate-700 bg-slate-100 px-1.5 py-0.5 rounded text-[10px] md:text-[11px] truncate max-w-[90px]">{nama}</span>
                   <Button 
                     variant="outline" 
                     size="sm" 
                     disabled={isSubmitting}
                     className="h-4 text-[8px] px-1.5 py-0 border-yellow-300 text-yellow-700 bg-yellow-50 hover:bg-yellow-100 rounded-full shrink-0"
                     onClick={() => handleSamain(nama, userOrders)}
                   >
                     Samain
                   </Button>
                 </div>
                 <ul className="list-disc pl-4 text-slate-600 text-[10px] md:text-[11px] space-y-0.5">
                   {userOrders.map(o => (
                     <li key={o.id}>
                       {o.kantin_menus?.nama || o.kantin_addons?.nama}
                       {(o.deskripsi_pesanan || o.deskripsi_addon) && (
                         <span className="italic text-slate-400"> ({o.deskripsi_pesanan || o.deskripsi_addon})</span>
                       )}
                     </li>
                   ))}
                 </ul>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Search Bar */}
      <div className="sticky top-12 md:top-14 z-20 bg-white/90 backdrop-blur-md py-2 -mx-3 px-3 md:mx-0 md:px-0 border-b border-yellow-100">
        <div className="relative max-w-lg mx-auto md:mx-0 shadow-sm rounded-full">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
          <Input 
            type="text"
            placeholder="Cari menu..." 
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="pl-9 h-9 md:h-11 bg-white rounded-full border-yellow-300 focus-visible:ring-yellow-500 text-sm md:text-base"
          />
        </div>
      </div>

      <div className="space-y-6 md:space-y-10">
        {Object.keys(groupedMenus).length === 0 ? (
          <p className="text-sm text-slate-500">Tidak ada menu yang cocok.</p>
        ) : null}

        {Object.entries(groupedMenus).map(([groupName, groupItems]) => {
          const currentJakartaTime = jakartaClock.timeStr
          return (
          <div key={groupName} className="space-y-3 md:space-y-4">
            {/* Category Header */}
            <div className="flex items-center gap-3">
              <h2 className="text-base md:text-xl font-black text-yellow-800 whitespace-nowrap">{groupName}</h2>
              <div className="flex-1 h-[2px] bg-yellow-100 rounded-full"></div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3 md:gap-6">
              {groupItems.map((menu) => {
                const closedReason = getMenuClosedReason(menu, currentJakartaTime, { hasLatePermit: canRequestCutoffItems })
                const isTutup = closedReason !== null
                const isHabis = menu.is_habis === true
                const isDisabled = isTutup || isHabis
                const isPastCutoffActive =
                  menu.is_active !== false &&
                  !!menu.jam_tutup &&
                  currentJakartaTime >= menu.jam_tutup.substring(0, 5)
                const isUnlockedByLatePermit = !isDisabled && isPastCutoffActive && hasActiveLatePermit
                const isLateQueueMode = !isDisabled && isPastCutoffActive && !hasActiveLatePermit
                const secUntilCutoff =
                  nowMs > 0 && menu.is_active !== false && !isHabis
                    ? getSecondsUntilCutoff(menu.jam_tutup, jakartaClock.totalSeconds)
                    : null
                const isClosingSoon =
                  secUntilCutoff !== null && secUntilCutoff > 0 && secUntilCutoff <= PRE_CUTOFF_WARNING_SECONDS
                return (
        <Card
          key={menu.id}
          className={`overflow-hidden border-yellow-200 flex flex-col ${isDisabled ? 'opacity-60 grayscale cursor-not-allowed' : isLateQueueMode ? 'border-amber-300 bg-amber-50/15' : ''}`}
          onClick={
            isTutup && !isHabis
              ? () => setClosedDialogTarget({ menuName: menu.nama, reason: closedReason!, jamTutup: menu.jam_tutup })
              : undefined
          }
        >
          {menu.foto_url && (
            <div className="h-32 md:h-48 w-full bg-slate-100">
              <img src={menu.foto_url} alt={menu.nama} className="object-cover w-full h-full" />
            </div>
          )}
          <CardHeader className="px-3 py-2 md:px-6 md:py-4">
            <div className="flex justify-between items-start gap-2">
              <div className="min-w-0">
                <div className="flex gap-1.5 items-center flex-wrap">
                  <CardTitle className={`text-sm md:text-base leading-tight truncate ${isDisabled ? 'text-slate-500' : ''}`}>{menu.nama}</CardTitle>
                  {isHabis && <span className="bg-slate-200 text-slate-700 text-[9px] font-bold px-1.5 py-0.5 rounded shrink-0">HABIS</span>}
                  {!isHabis && isTutup && (
                    <span className="bg-red-100 text-red-700 text-[9px] font-bold px-1.5 py-0.5 rounded shrink-0">
                      {closedReason === 'cutoff' && menu.jam_tutup ? `TUTUP ${menu.jam_tutup.substring(0, 5)}` : 'TUTUP'}
                    </span>
                  )}
                  {!isDisabled && isUnlockedByLatePermit && (
                    <span className="bg-emerald-100 text-emerald-800 text-[9px] font-bold px-1.5 py-0.5 rounded shrink-0">
                      ✏️ REVISI 5M
                    </span>
                  )}
                  {!isDisabled && isLateQueueMode && (
                    <span className="bg-amber-100 text-amber-800 border border-amber-300 text-[9px] font-bold px-1.5 py-0.5 rounded shrink-0">
                      ⏰ LEWAT JAM
                    </span>
                  )}
                  {!isDisabled && !isPastCutoffActive && isClosingSoon && secUntilCutoff !== null && (
                    <span className="bg-amber-100 text-amber-900 border border-amber-300 text-[9px] font-bold px-1.5 py-0.5 rounded tabular-nums shrink-0">
                      ⏳ {formatCountdown(secUntilCutoff)}
                    </span>
                  )}
                </div>
                <CardDescription className="font-mono mt-0.5 text-yellow-600 font-bold text-xs">{menu.kode_unik}</CardDescription>
              </div>
              <span className="font-bold text-sm md:text-base text-slate-700 shrink-0">Rp {menu.harga.toLocaleString('id-ID')}</span>
            </div>
          </CardHeader>
          <CardContent className="flex-1 px-3 py-0 md:px-6 md:py-2">
            <p className="text-xs text-slate-600 line-clamp-2">{menu.deskripsi}</p>
            {menu.jam_tutup && (
              <p className="text-[10px] text-red-500 font-semibold mt-1">Close: {menu.jam_tutup.substring(0, 5)}</p>
            )}
          </CardContent>
          <CardFooter className="px-3 py-2 md:px-6 md:py-4">
            {isDisabled ? (
              <Button
                type="button"
                disabled
                className="w-full h-10 rounded-md text-sm font-semibold bg-slate-200 text-slate-500 cursor-not-allowed"
              >
                {isHabis
                  ? 'Menu Sedang Habis'
                  : closedReason === 'cutoff' && menu.jam_tutup
                    ? `Tutup Jam ${menu.jam_tutup.substring(0, 5)}`
                    : 'Menu Sedang Tutup'}
              </Button>
            ) : (
            <Dialog open={isOpen && selectedMenu?.id === menu.id} onOpenChange={(open) => {
              if (open) {
                setSelectedMenu(menu)
                setCustomDesc('')
                setWartegNasi('')
                setWartegLauk('')
                setWartegSayur('')
                setSelectedWartegItemIds([])
                setSelectedAddon('none')
                setAddonDesc('')
                setPin('')
                setIsOpen(true)
              } else {
                setIsOpen(false)
                setSelectedMenu(null)
              }
            }}>
              <DialogTrigger className={`w-full text-white h-10 rounded-md text-sm font-semibold transition-colors ${isLateQueueMode ? 'bg-amber-600 hover:bg-amber-700' : 'bg-yellow-500 hover:bg-yellow-600'}`}>
                {isUnlockedByLatePermit ? 'Pesan / Revisi Telat' : isLateQueueMode ? 'Ajukan Pesan Telat' : 'Ingin Pesan'}
              </DialogTrigger>
              <DialogContent className="sm:max-w-[425px] max-h-[90vh] overflow-y-auto">
                <DialogHeader>
                  <DialogTitle>Pesan {menu.nama}</DialogTitle>
                  <DialogDescription>
                    Isi detail pesanan Anda di bawah ini.
                  </DialogDescription>
                </DialogHeader>
                
                {menu.foto_url && (
                  <img src={menu.foto_url} alt={menu.nama} className="w-full h-32 object-cover rounded-md mb-4" />
                )}

                <form onSubmit={handlePesan} className="space-y-4">
                  <div className="flex justify-between items-center bg-slate-50 border p-2 rounded mb-2">
                    <div>
                      <p className="text-xs font-bold text-slate-800">{activeProfile?.nama}</p>
                      <p className="text-[10px] text-slate-500">{activeProfile?.divisi || 'Tanpa Divisi'}</p>
                    </div>
                    <Button 
                      variant="outline" 
                      size="sm" 
                      className="h-6 text-[10px] text-red-600 border-red-200 hover:bg-red-50"
                      onClick={() => {
                        clearUserSessionStorage()
                        window.location.href = '/login'
                      }}
                      type="button"
                    >
                      Logout
                    </Button>
                  </div>



                  <div className="border-t border-slate-200 my-4 pt-4">
                    <h4 className="font-semibold text-sm mb-3">Detail Makanan</h4>
                    {menu.tipe_form === 'warteg' ? (
                      <div className="space-y-3 bg-slate-50 p-3 border rounded-md border-slate-200">
                        <div className="bg-yellow-50/80 p-2.5 rounded border border-yellow-200 text-xs text-yellow-900 mb-2">
                          <div className="font-bold mb-2 border-b border-yellow-200/50 pb-1">Pilih Kombinasi (Opsional):</div>
                          <div className="grid grid-cols-2 gap-x-2 gap-y-1 font-medium">
                             {Object.keys(wartegItemsByCategory).length > 0 ? (
                               Object.entries(wartegItemsByCategory).flatMap(([cat, items]) => 
                                 items.map(item => (
                                   <label key={item.id} className="flex items-center gap-1.5 cursor-pointer hover:bg-yellow-100 rounded px-1 py-0.5">
                                     <input 
                                       type="checkbox" 
                                       className="accent-yellow-600 w-3 h-3"
                                       checked={selectedWartegItemIds.includes(item.id)}
                                       onChange={(e) => {
                                         if (e.target.checked) setSelectedWartegItemIds([...selectedWartegItemIds, item.id])
                                         else setSelectedWartegItemIds(selectedWartegItemIds.filter(id => id !== item.id))
                                       }}
                                     />
                                     <span>{item.nama} <span className="text-[10px] text-yellow-700">({item.harga / 1000}k)</span></span>
                                   </label>
                                 ))
                               )
                             ) : (
                               <span className="text-slate-400 italic">Belum ada acuan harga.</span>
                             )}
                          </div>
                          <div className="text-[10px] italic mt-2 text-yellow-700">*Ceklis untuk isi otomatis form di bawah & kalkulasi estimasi harga. Total akhir disesuaikan Admin.</div>
                        </div>

                        <div className="grid gap-2">
                          <Label>Nasi</Label>
                          <Input value={wartegNasi} onChange={(e) => setWartegNasi(e.target.value)} placeholder="Putih / Merah / Setengah" className="bg-white" />
                        </div>
                        <div className="grid gap-2">
                          <Label>Lauk</Label>
                          <Input value={wartegLauk} onChange={(e) => setWartegLauk(e.target.value)} placeholder="Ayam, Ikan, Telor..." className="bg-white" />
                        </div>
                        <div className="grid gap-2">
                          <Label>Sayur</Label>
                          <Input value={wartegSayur} onChange={(e) => setWartegSayur(e.target.value)} placeholder="Sayur Nangka, Oreg, Mustofa..." className="bg-white" />
                        </div>
                      </div>
                    ) : (
                      <div className="grid gap-2">
                        <Label>Catatan (Opsional)</Label>
                        <Textarea 
                          placeholder="Misal: pedas, tambah kecap, dll" 
                          value={customDesc}
                          onChange={(e) => setCustomDesc(e.target.value)}
                        />
                      </div>
                    )}
                  </div>

                  <div className="border-t border-slate-200 my-4 pt-4">
                    <h4 className="font-semibold text-sm mb-3">Tambahan (Add-ons)</h4>
                    <div className="grid gap-2">
                      <Label>Pilih Minuman / Buah / Kerupuk</Label>
                      <select 
                        value={selectedAddon} 
                        onChange={(e) => setSelectedAddon(e.target.value)}
                        className="flex h-10 w-full rounded-md border border-slate-200 bg-white px-3 py-2 text-sm"
                      >
                        <option value="none">Tidak ada tambahan</option>
                        {Object.entries(addonsByCategory).map(([cat, items]) => (
                          <optgroup key={cat} label={cat.toUpperCase()}>
                            {items.map(addon => (
                              <option key={addon.id} value={addon.id}>
                                {addon.nama} (+Rp {addon.harga.toLocaleString('id-ID')})
                              </option>
                            ))}
                          </optgroup>
                        ))}
                      </select>
                    </div>
                    {selectedAddon !== 'none' && (
                      <div className="grid gap-2 mt-3">
                        <Label>Catatan Add-on</Label>
                        <Input 
                          placeholder="Misal: Es teh manis, dingin, dll" 
                          value={addonDesc}
                          onChange={(e) => setAddonDesc(e.target.value)}
                        />
                      </div>
                    )}
                  </div>

                  <div className="pt-4 flex items-center justify-between border-t border-slate-200">
                    <div className="flex flex-col">
                      <span className="text-xs text-slate-500 font-bold uppercase tracking-wider">Estimasi Harga</span>
                      <span className="text-lg font-black text-yellow-600">Rp {estimasiHarga.toLocaleString('id-ID')}</span>
                    </div>
                    <div className="flex gap-2">
                      <Button type="button" variant="outline" onClick={() => setIsOpen(false)} disabled={isSubmitting}>Batal</Button>
                      <Button type="submit" disabled={isSubmitting} className="bg-yellow-500 hover:bg-yellow-600 text-white">
                        {isSubmitting ? 'Memproses...' : 'Kirim Pesanan'}
                      </Button>
                    </div>
                  </div>
                </form>
              </DialogContent>
            </Dialog>
            )}
          </CardFooter>
        </Card>
                )
              })}
            </div>
          </div>
          )
        })}
      </div>
      <ClosedMenuDialog
        target={closedDialogTarget}
        onClose={() => setClosedDialogTarget(null)}
        lateFeatureEnabled={lateFeatureEnabled}
      />

      <LateRequestDialog
        open={Boolean(pendingLateSubmission)}
        items={pendingLateSubmission?.previewItems || []}
        totalPrice={pendingLateSubmission?.totalPrice || 0}
        userSaldo={pendingLateSubmission?.userSaldo ?? activeProfile?.saldo ?? 0}
        isSubmitting={isSubmitting}
        onCancel={() => setPendingLateSubmission(null)}
        onSubmit={handleConfirmLateSubmission}
      />
    </div>
  )
}
