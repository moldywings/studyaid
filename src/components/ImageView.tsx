import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { extOf } from "../lib/paths";

export default function ImageView({ path }: { path: string }) {
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let u: string | null = null;
    api
      .readBytes(path)
      .then((bytes) => {
        const type = extOf(path) === "svg" ? "image/svg+xml" : `image/${extOf(path).replace("jpg", "jpeg")}`;
        u = URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
        setUrl(u);
      })
      .catch((e) => setError(String(e.message ?? e)));
    return () => {
      if (u) URL.revokeObjectURL(u);
    };
  }, [path]);
  if (error) return <div className="empty-state muted">{error}</div>;
  return <div className="image-view">{url && <img src={url} alt={path} />}</div>;
}
