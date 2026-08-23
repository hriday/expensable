"use client";
import { useRef, useState } from "react";

const ACCEPT = "image/jpeg,image/png,image/webp,image/heic,application/pdf";

export function ReceiptUpload({ onUploaded }: { onUploaded: () => void }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragOver, setDragOver] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [errors, setErrors] = useState<Array<{ name: string; message: string }>>([]);

  async function uploadFiles(files: FileList | File[]) {
    const list = Array.from(files);
    if (list.length === 0) return;
    setUploading(true);
    const nextErrors: Array<{ name: string; message: string }> = [];
    for (const file of list) {
      const body = new FormData();
      body.append("file", file);
      try {
        const res = await fetch("/api/receipts", { method: "POST", body });
        const data = await res.json().catch(() => null);
        if (!res.ok || data === null) {
          nextErrors.push({ name: file.name, message: data?.error ?? "upload failed" });
        }
      } catch {
        nextErrors.push({ name: file.name, message: "upload failed — check your connection" });
      }
    }
    setErrors(nextErrors);
    setUploading(false);
    onUploaded();
  }

  return (
    <div>
      <div
        role="button"
        tabIndex={0}
        onClick={() => inputRef.current?.click()}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") inputRef.current?.click();
        }}
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(false);
          if (e.dataTransfer.files?.length) uploadFiles(e.dataTransfer.files);
        }}
        className={`flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed p-8 text-center transition-colors ${
          dragOver ? "border-brand bg-brand-surface" : "border-line bg-card"
        }`}
      >
        <p className="text-sm font-medium text-ink-2">
          {uploading ? "Uploading…" : "Drag and drop receipts here, or click to choose files"}
        </p>
        <p className="mt-1 text-xs text-ink-3">JPEG, PNG, WEBP, HEIC, or PDF</p>
        <input
          ref={inputRef}
          type="file"
          multiple
          accept={ACCEPT}
          className="hidden"
          onChange={(e) => {
            if (e.target.files?.length) uploadFiles(e.target.files);
            e.target.value = "";
          }}
        />
      </div>
      {errors.length > 0 && (
        <ul className="mt-3 space-y-1 text-sm text-status-danger">
          {errors.map((e, i) => (
            <li key={i}>
              {e.name}: {e.message}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
