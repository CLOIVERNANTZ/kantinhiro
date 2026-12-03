'use client'

import { useState } from 'react'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { Label } from '@/components/ui/label'
import { AlertCircle, Clock, MessageCircle } from 'lucide-react'
import { CLOSED_MENU_IMAGE } from '@/lib/orderClient'

export interface LateRequestPreviewItem {
  nama: string
  note?: string
  harga: number
  isLate: boolean
  jamTutup?: string | null
}

interface LateRequestDialogProps {
  open: boolean
  items: LateRequestPreviewItem[]
  totalPrice: number
  userSaldo: number
  isSubmitting: boolean
  onCancel: () => void
  onSubmit: (reason: string) => Promise<void> | void
}

export default function LateRequestDialog({
  open,
  items,
  totalPrice,
  userSaldo,
  isSubmitting,
  onCancel,
  onSubmit,
}: LateRequestDialogProps) {
  const [reason, setReason] = useState('')
  const [errorMsg, setErrorMsg] = useState('')

  const handleOpenChange = (isOpen: boolean) => {
    if (!isOpen && !isSubmitting) {
      setReason('')
      setErrorMsg('')
      onCancel()
    }
  }

  const handleConfirm = async () => {
    const trimmed = reason.trim()
    if (trimmed.length < 5) {
      setErrorMsg('Tuliskan alasan singkat minimal 5 karakter ya Kak.')
      return
    }
    setErrorMsg('')
    await onSubmit(trimmed)
    setReason('')
  }

  const sisaSaldo = userSaldo - totalPrice

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-lg w-[94vw] max-h-[90vh] overflow-y-auto rounded-2xl border-2 border-amber-200 bg-white p-5">
        <DialogHeader>
          <DialogTitle className="text-center text-amber-900 font-black text-base sm:text-lg">
            Ada Menu Lewat Jam Tutup Nih Kak 😿🐾
          </DialogTitle>
        </DialogHeader>

        <div className="flex justify-center">
          <img
            src={CLOSED_MENU_IMAGE}
            alt="Kucing imut mengabari ada menu lewat jam tutup"
            className="max-h-40 w-auto rounded-xl object-cover shadow-sm border-2 border-amber-200"
          />
        </div>

        <div className="space-y-3 text-xs text-slate-700">
          <p className="text-center text-slate-600 leading-relaxed">
            Keranjangmu mengandung menu yang sudah lewat jam tutup. Seluruh keranjang akan diajukan dalam <strong>1 paket</strong> ke Mas Yana.
          </p>

          {/* Daftar Keranjang Campur */}
          <div className="rounded-xl border border-amber-200 bg-amber-50/40 p-3 space-y-1.5 max-h-40 overflow-y-auto">
            {items.map((item, idx) => (
              <div key={idx} className="flex items-start justify-between gap-2 text-xs">
                <div className="min-w-0 flex-1">
                  <span className="font-bold text-slate-800">• {item.nama}</span>
                  {item.note && <span className="text-amber-800 italic"> ({item.note})</span>}
                  {item.isLate && (
                    <span className="ml-1.5 inline-flex items-center gap-0.5 text-[10px] font-bold bg-red-100 text-red-700 px-1.5 py-0.5 rounded">
                      <Clock className="h-2.5 w-2.5" />
                      Telat{item.jamTutup ? ` ${item.jamTutup.substring(0, 5)}` : ''}
                    </span>
                  )}
                </div>
                <span className="font-bold text-amber-700 shrink-0 tabular-nums">
                  Rp {item.harga.toLocaleString('id-ID')}
                </span>
              </div>
            ))}
            <div className="border-t border-amber-200/80 pt-1.5 flex justify-between font-black text-amber-900">
              <span>Total Paket ({items.length} item)</span>
              <span>Rp {totalPrice.toLocaleString('id-ID')}</span>
            </div>
          </div>

          <div className="bg-slate-50 border border-slate-200 rounded-lg px-3 py-2 text-[11px] text-slate-600 space-y-1">
            <div className="flex justify-between font-semibold">
              <span>Saldo Sekarang:</span>
              <span>Rp {userSaldo.toLocaleString('id-ID')}</span>
            </div>
            <div className="flex justify-between font-bold text-amber-800">
              <span>Estimasi Sisa Saldo:</span>
              <span>Rp {sisaSaldo.toLocaleString('id-ID')}</span>
            </div>
            <p className="text-[10px] text-slate-500 pt-1 border-t border-slate-200 leading-snug">
              Saldo langsung dipotong saat pengajuan dikirim. Jika Mas Yana menyetujui, pesanan masuk Rekapan + kamu dapat <strong>5 menit revisi</strong>. Jika ditolak, saldo kembali <strong>100%</strong>.
            </p>
          </div>

          <div className="space-y-1.5">
            <Label className="text-xs font-bold text-amber-900">
              Alasan Mendesak (Wajib Diisi &amp; Dikirim ke WA Mas Yana)
            </Label>
            <Textarea
              value={reason}
              onChange={(e) => {
                setReason(e.target.value)
                if (errorMsg) setErrorMsg('')
              }}
              placeholder="Contoh: Baru keluar meeting / baru kembali dari kunjungan..."
              className="bg-white border-amber-300 text-xs min-h-[72px]"
              maxLength={220}
              disabled={isSubmitting}
            />
            {errorMsg && (
              <p className="text-[11px] font-bold text-red-600 flex items-center gap-1">
                <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                {errorMsg}
              </p>
            )}
          </div>
        </div>

        <DialogFooter className="flex flex-col-reverse sm:flex-row gap-2 pt-2">
          <Button
            type="button"
            variant="outline"
            disabled={isSubmitting}
            onClick={() => handleOpenChange(false)}
            className="w-full sm:w-auto font-bold border-slate-200"
          >
            Batal
          </Button>
          <Button
            type="button"
            disabled={isSubmitting}
            onClick={handleConfirm}
            className="w-full sm:flex-1 bg-amber-500 hover:bg-amber-600 text-white font-bold text-xs sm:text-sm h-10"
          >
            <MessageCircle className="h-4 w-4 mr-1.5" />
            {isSubmitting ? 'Mengajukan...' : 'Ajukan Pesanan & Kirim WA Mas Yana'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
