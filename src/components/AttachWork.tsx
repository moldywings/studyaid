// Photos or a PDF of the learner's work, attached to an answer for the tutor
// to look at. Pictures are shrunk to a sensible size and sent as JPEG; a PDF
// is sent as pictures of its first pages.

import { useRef, useState } from "react";

import { tr } from "../i18n";
import { openPdf } from "../lib/pdf";

/** Most pictures (photos plus PDF pages) sent with one answer. */
export const MAX_PICTURES = 6;
/** The longest side of a picture sent to the tutor, in pixels. */
const MAX_SIDE = 1600;

export interface Attached {
  /** The file it came from. */
  name: string;
  /** Base64 JPEG, without the data: prefix. */
  data: string;
}

/** A canvas as base64 JPEG on white. */
function jpeg(canvas: HTMLCanvasElement): string {
  const url = canvas.toDataURL("image/jpeg", 0.85);
  return url.slice(url.indexOf(",") + 1);
}

function fit(w: number, h: number) {
  const k = Math.min(1, MAX_SIDE / Math.max(w, h));
  return { w: Math.max(1, Math.round(w * k)), h: Math.max(1, Math.round(h * k)) };
}

async function fromImage(file: File): Promise<Attached[]> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error(tr("{name} couldn't be read as a picture.", { name: file.name })));
      i.src = url;
    });
    const { w, h } = fit(img.naturalWidth, img.naturalHeight);
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const ctx = c.getContext("2d")!;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    return [{ name: file.name, data: jpeg(c) }];
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function fromPdf(file: File, room: number): Promise<Attached[]> {
  const task = openPdf(new Uint8Array(await file.arrayBuffer()));
  const doc = await task.promise;
  const out: Attached[] = [];
  try {
    const pages = Math.min(doc.numPages, room);
    for (let n = 1; n <= pages; n++) {
      const page = await doc.getPage(n);
      const base = page.getViewport({ scale: 1 });
      const scale = MAX_SIDE / Math.max(base.width, base.height);
      const vp = page.getViewport({ scale });
      const c = document.createElement("canvas");
      c.width = Math.round(vp.width);
      c.height = Math.round(vp.height);
      await page.render({ canvas: c, viewport: vp }).promise;
      out.push({ name: doc.numPages > 1 ? tr("{name}, page {n}", { name: file.name, n }) : file.name, data: jpeg(c) });
    }
  } finally {
    void task.destroy();
  }
  return out;
}

/** A button to attach photos or a PDF of your work, and the attached ones. */
export default function AttachWork({
  files,
  onChange,
  disabled,
  onError,
}: {
  files: Attached[];
  onChange: (f: Attached[]) => void;
  disabled?: boolean;
  onError: (message: string) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [reading, setReading] = useState(false);
  const full = files.length >= MAX_PICTURES;

  const add = async (picked: File[]) => {
    setReading(true);
    let all = [...files];
    try {
      for (const f of picked) {
        const room = MAX_PICTURES - all.length;
        if (room <= 0) {
          onError(tr("You can attach up to {n} pictures or PDF pages.", { n: MAX_PICTURES }));
          break;
        }
        const isPdf = f.type === "application/pdf" || /\.pdf$/i.test(f.name);
        const got = isPdf ? await fromPdf(f, room) : await fromImage(f);
        all = [...all, ...got.slice(0, room)];
      }
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setReading(false);
      onChange(all);
    }
  };

  return (
    <div className="attach-work">
      {files.map((f, i) => (
        <span key={i} className="attach-work-thumb" title={f.name}>
          <img src={`data:image/jpeg;base64,${f.data}`} alt={f.name} />
          <button className="icon-button" aria-label={tr("Remove {name}", { name: f.name })} disabled={disabled} onClick={() => onChange(files.filter((_, j) => j !== i))}>
            ×
          </button>
        </span>
      ))}
      <button
        className="link small"
        disabled={disabled || reading || full}
        title={tr("Attach a photo or PDF of your work, like a worked solution on paper")}
        onClick={() => input.current?.click()}
      >
        {reading ? tr("Reading…") : files.length ? tr("📎 Add more") : tr("📎 Attach a photo or PDF")}
      </button>
      <input
        ref={input}
        type="file"
        multiple
        hidden
        accept="image/*,.pdf,application/pdf"
        onChange={(e) => {
          const list = [...(e.target.files ?? [])];
          e.target.value = "";
          if (list.length) void add(list);
        }}
      />
    </div>
  );
}
