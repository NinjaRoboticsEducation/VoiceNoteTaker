/**
 * Document Picture-in-Picture window manager for the Under-Camera Floating Teleprompter.
 * Keeps styles mirrored from the Side Panel document and mounts a container node for React createPortal.
 */

interface DocumentPictureInPictureOptions {
  width?: number;
  height?: number;
  disallowReturnToOpener?: boolean;
}

interface DocumentPictureInPictureApi {
  window: Window | null;
  requestWindow: (options?: DocumentPictureInPictureOptions) => Promise<Window>;
}

function getDocumentPipApi(): DocumentPictureInPictureApi | null {
  if (typeof window === 'undefined') return null;
  const candidate = (window as unknown as { documentPictureInPicture?: DocumentPictureInPictureApi })
    .documentPictureInPicture;
  if (!candidate || typeof candidate.requestWindow !== 'function') {
    return null;
  }
  return candidate;
}

export function isDocumentPipSupported(): boolean {
  return getDocumentPipApi() !== null;
}

function copyStylesIntoPipDocument(sourceDoc: Document, targetDoc: Document): void {
  // Remove any stale cloned styles before re-copying
  targetDoc.head.querySelectorAll('[data-vnt-pip-style="true"]').forEach((el) => el.remove());

  for (const sheet of Array.from(sourceDoc.styleSheets)) {
    try {
      const rules = sheet.cssRules;
      if (rules && rules.length > 0) {
        const styleEl = targetDoc.createElement('style');
        styleEl.setAttribute('data-vnt-pip-style', 'true');
        const cssText = Array.from(rules)
          .map((rule) => rule.cssText)
          .join('\n');
        styleEl.textContent = cssText;
        targetDoc.head.appendChild(styleEl);
        continue;
      }
    } catch {
      // Cross-origin stylesheet fallback: copy <link rel="stylesheet">
    }
    if (sheet.href) {
      const link = targetDoc.createElement('link');
      link.rel = 'stylesheet';
      link.href = sheet.href;
      link.setAttribute('data-vnt-pip-style', 'true');
      targetDoc.head.appendChild(link);
    }
  }
}

export interface PipSession {
  window: Window;
  container: HTMLDivElement;
  close: () => void;
}

export async function openTeleprompterPipWindow(options?: {
  title?: string;
  width?: number;
  height?: number;
  onClose?: () => void;
}): Promise<PipSession | null> {
  const api = getDocumentPipApi();
  if (!api) return null;

  const pipWindow = await api.requestWindow({
    width: options?.width ?? 520,
    height: options?.height ?? 220,
    disallowReturnToOpener: false,
  });

  const targetDoc = pipWindow.document;
  targetDoc.title = options?.title ?? 'VoiceNoteTaker Teleprompter';
  targetDoc.documentElement.lang = document.documentElement.lang || 'en';
  targetDoc.body.className = 'pip-body';

  copyStylesIntoPipDocument(document, targetDoc);

  // Create safe React portal host using DOM methods only (no unsafe HTML injection)
  let container = targetDoc.getElementById('vnt-pip-root') as HTMLDivElement | null;
  if (!container) {
    container = targetDoc.createElement('div');
    container.id = 'vnt-pip-root';
    container.style.width = '100%';
    container.style.height = '100%';
    targetDoc.body.appendChild(container);
  }

  let closed = false;
  const handlePageHide = () => {
    if (closed) return;
    closed = true;
    options?.onClose?.();
  };
  pipWindow.addEventListener('pagehide', handlePageHide, { once: true });

  const close = () => {
    if (closed) return;
    closed = true;
    pipWindow.removeEventListener('pagehide', handlePageHide);
    try {
      if (!pipWindow.closed) {
        pipWindow.close();
      }
    } catch {
      // Ignore already-closed window errors
    }
  };

  return {
    window: pipWindow,
    container,
    close,
  };
}
