// Small in-app dialogs. Browser prompt()/confirm() don't work inside the
// desktop webview, so the app has its own.

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";

import { tr } from "../i18n";
type Request =
  | { kind: "prompt"; title: string; label?: string; initial?: string; confirm?: string; resolve: (v: string | null) => void }
  | { kind: "confirm"; title: string; message: string; confirm?: string; danger?: boolean; resolve: (v: boolean) => void };

interface Toast {
  id: number;
  text: string;
  error?: boolean;
}

interface DialogApi {
  prompt(title: string, opts?: { label?: string; initial?: string; confirm?: string }): Promise<string | null>;
  confirm(title: string, message: string, opts?: { confirm?: string; danger?: boolean }): Promise<boolean>;
  toast(text: string, error?: boolean): void;
}

const Ctx = createContext<DialogApi | null>(null);

export function useDialogs(): DialogApi {
  const c = useContext(Ctx);
  if (!c) throw new Error(tr("DialogProvider missing"));
  return c;
}

export function DialogProvider({ children }: { children: ReactNode }) {
  const [req, setReq] = useState<Request | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const nextId = useRef(1);

  const api: DialogApi = {
    prompt: useCallback(
      (title, opts) => new Promise<string | null>((resolve) => setReq({ kind: "prompt", title, ...opts, resolve })),
      [],
    ),
    confirm: useCallback(
      (title, message, opts) => new Promise<boolean>((resolve) => setReq({ kind: "confirm", title, message, ...opts, resolve })),
      [],
    ),
    toast: useCallback((text: string, error = false) => {
      const id = nextId.current++;
      setToasts((t) => [...t, { id, text, error }]);
      setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), error ? 6000 : 3000);
    }, []),
  };

  return (
    <Ctx.Provider value={api}>
      {children}
      {req && <DialogView req={req} close={() => setReq(null)} />}
      <div className="toasts" role="status">
        {toasts.map((t) => (
          <div key={t.id} className={`toast${t.error ? " is-error" : ""}`}>
            {t.text}
          </div>
        ))}
      </div>
    </Ctx.Provider>
  );
}

function DialogView({ req, close }: { req: Request; close: () => void }) {
  const [value, setValue] = useState(req.kind === "prompt" ? (req.initial ?? "") : "");
  const input = useRef<HTMLInputElement>(null);
  const okButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (req.kind === "prompt") {
      input.current?.focus();
      input.current?.select();
    } else {
      okButton.current?.focus();
    }
  }, [req]);

  const finish = (ok: boolean) => {
    if (req.kind === "prompt") req.resolve(ok && value.trim() ? value.trim() : null);
    else req.resolve(ok);
    close();
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && finish(false)}>
      <form
        className="modal dialog"
        onSubmit={(e) => {
          e.preventDefault();
          finish(true);
        }}
        onKeyDown={(e) => e.key === "Escape" && finish(false)}
      >
        <h2>{req.title}</h2>
        {req.kind === "prompt" ? (
          <label className="field">
            {req.label && <span>{req.label}</span>}
            <input ref={input} value={value} onChange={(e) => setValue(e.target.value)} />
          </label>
        ) : (
          <p className="muted">{req.message}</p>
        )}
        <div className="dialog-buttons">
          <button type="button" onClick={() => finish(false)}>
            {tr("Cancel")}</button>
          <button
            ref={okButton}
            type="submit"
            className={req.kind === "confirm" && req.danger ? "danger" : "primary"}
            disabled={req.kind === "prompt" && !value.trim()}
          >
            {req.confirm ?? tr("OK")}
          </button>
        </div>
      </form>
    </div>
  );
}
