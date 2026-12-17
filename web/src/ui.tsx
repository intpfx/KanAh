import { useLayoutEffect, useId, useRef, type ReactNode } from "react";
import { GlassPane, useDialogViewport } from "./glass";
import { CircleAlert, LoaderCircle, X } from "lucide-react";

export function Status({ busy, error, children }: { busy?: boolean; error?: boolean; children: ReactNode }) {
  return <div className={"status " + (error ? "status-error" : "")} role="status">
    {busy && <LoaderCircle className="spinner" size={17} />}
    {error && <CircleAlert size={17} />}
    <span>{children}</span>
  </div>;
}

export function Dialog({ title, children, className = "", onClose }: {
  title: string; children: ReactNode; className?: string; onClose: () => void;
}) {
  useDialogViewport();
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog ref={ref} className={"dialog " + className} aria-labelledby={id}
    onCancel={event => { event.preventDefault(); onClose(); }}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="dialog-body">
      <header className="dialog-heading" data-glass-host="">
        <GlassPane expanded />
        <h2 id={id}>{title}</h2>
        <button type="button" className="icon-button" title="关闭" aria-label="关闭" onClick={onClose}><X size={21} /></button>
      </header>
      {children}
    </div>
  </dialog>;
}

export function sizeLabel(bytes: number | undefined) {
  if (bytes === undefined) return "";
  if (bytes < 1024 * 1024) return Math.max(1, Math.round(bytes / 1024)) + " KB";
  if (bytes >= 1024 ** 3) return (bytes / 1024 ** 3).toFixed(2) + " GB";
  return (bytes / (1024 * 1024)).toFixed(1) + " MB";
}

export function errorText(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message : fallback;
}
