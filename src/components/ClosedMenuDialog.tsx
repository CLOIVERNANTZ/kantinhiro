'use client'

import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { CLOSED_MENU_IMAGE, MenuClosedReason } from '@/lib/orderClient'

export interface ClosedMenuDialogTarget {
  menuName: string
  reason: Exclude<MenuClosedReason, null>
  jamTutup?: string | null
}

interface ClosedMenuDialogProps {
  target: ClosedMenuDialogTarget | null
  onClose: () => void
  lateFeatureEnabled: boolean
}

export default function ClosedMenuDialog({
  target,
  onClose,
  lateFeatureEnabled,
}: ClosedMenuDialogProps) {
  const isInactive = target?.reason === 'inactive'
  const jamLabel = target?.jamTutup ? ` (${target.jamTutup.substring(0, 5)} WIB)` : ''

  return (
    <Dialog open={!!target} onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent className="sm:max-w-md w-[92vw] mx-auto rounded-2xl border-2 border-amber-200 bg-white p-5">
        <DialogHeader>
          <DialogTitle className="text-center text-amber-900 font-black text-base sm:text-lg">
            {isInactive ? 'Yah, Tokonya Lagi Tutup Nih Kak 😿🐾' : 'Yah, Udah Lewat Jam Tutup Nih Kak 😿🐾'}
          </DialogTitle>
        </DialogHeader>

        <div className="flex justify-center pt-1">
          <img
            src={CLOSED_MENU_IMAGE}
            alt="Kucing imut mengabari pesanan sedang tutup"
            className="max-h-52 w-auto rounded-xl object-cover shadow-md border-2 border-amber-200"
          />
        </div>

        <div className="py-2 text-center text-xs sm:text-sm text-slate-600 leading-relaxed space-y-2">
          {isInactive ? (
            <p>
              Menu <strong className="text-slate-800">{target?.menuName}</strong> sedang ditutup oleh Admin untuk hari ini.
              <br />
              Yuk pilih menu atau warung lain yang masih buka biar si meong gak ikutan sedih ya! 🍜💛
            </p>
          ) : (
            <p>
              Batas waktu pemesanan untuk <strong className="text-slate-800">{target?.menuName}</strong>
              {jamLabel} sudah lewat nih...
              <br />
              Yuk pilih menu lain yang masih buka ya! 🍜✨
            </p>
          )}
        </div>

        {!isInactive && !lateFeatureEnabled && (
          <p className="text-[11px] text-center text-slate-400 italic">
            Layanan pengajuan pesanan telat sedang dinonaktifkan oleh Admin.
          </p>
        )}

        <DialogFooter>
          <Button
            type="button"
            onClick={onClose}
            className="w-full font-bold bg-amber-500 hover:bg-amber-600 text-white rounded-xl h-10"
          >
            {isInactive ? 'OK Mengerti' : 'Pilih Menu Lain'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
