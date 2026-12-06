const SPLAT_EXTENSIONS = ["ply", "sog", "spz", "splat", "ksplat"];

/**
 * Window-level drag & drop for local files (no upload). Emits splat files
 * and (phase 5) config files. Shows the full-window drop overlay while a
 * file is dragged anywhere over the page.
 */
export class FileDrop {
  onSplat?: (file: File) => void;
  onConfig?: (file: File) => void;
  onUnsupported?: (name: string) => void;

  private readonly overlay: HTMLElement;
  private depth = 0;
  private disposed = false;

  private readonly hasFiles = (e: DragEvent): boolean =>
    e.dataTransfer?.types.includes("Files") ?? false;

  private readonly onDragEnter = (e: DragEvent): void => {
    if (!this.hasFiles(e)) return;
    e.preventDefault();
    this.depth += 1;
    this.overlay.classList.add("armed");
  };

  private readonly onDragOver = (e: DragEvent): void => {
    if (!this.hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer!.dropEffect = "copy";
  };

  private readonly onDragLeave = (e: DragEvent): void => {
    if (!this.hasFiles(e)) return;
    this.depth = Math.max(0, this.depth - 1);
    if (this.depth === 0) this.overlay.classList.remove("armed");
  };

  private readonly onDrop = (e: DragEvent): void => {
    if (!this.hasFiles(e)) return;
    e.preventDefault();
    this.depth = 0;
    this.overlay.classList.remove("armed");
    if (this.disposed) return;

    const files = Array.from(e.dataTransfer?.files ?? []);
    for (const file of files) {
      const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
      if (ext === "json") {
        this.onConfig?.(file);
      } else if (SPLAT_EXTENSIONS.includes(ext)) {
        this.onSplat?.(file);
      } else {
        this.onUnsupported?.(file.name);
      }
    }
  };

  constructor(overlay: HTMLElement) {
    this.overlay = overlay;
    window.addEventListener("dragenter", this.onDragEnter);
    window.addEventListener("dragover", this.onDragOver);
    window.addEventListener("dragleave", this.onDragLeave);
    window.addEventListener("drop", this.onDrop);
  }

  dispose(): void {
    this.disposed = true;
    window.removeEventListener("dragenter", this.onDragEnter);
    window.removeEventListener("dragover", this.onDragOver);
    window.removeEventListener("dragleave", this.onDragLeave);
    window.removeEventListener("drop", this.onDrop);
    this.overlay.classList.remove("armed");
  }
}
