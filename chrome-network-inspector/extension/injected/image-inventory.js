// Self-contained functions executed via chrome.scripting.executeScript({ func }).
// Must NOT reference any outer module-scope variables or imports.
export function extractImageInventory() {
  const MAX_IMAGES = 250;
  const safeUrl = (value) => {
    try {
      const original = String(value || '');
      const url = new URL(original, location.href);
      url.hash = '';
      if (url.password) url.password = '[redacted]';
      for (const key of [...url.searchParams.keys()]) {
        if (/token|secret|credential|authorization|api[-_]?key|access[-_]?key|signature|session|jwt|auth|code|password|passwd/i.test(key)) {
          url.searchParams.set(key, '[redacted]');
        }
      }
      if (original.startsWith('/') && url.origin === location.origin) return `${url.pathname}${url.search}`;
      return url.toString();
    } catch {
      return String(value || '').slice(0, 500);
    }
  };

  const oneLine = (value, max = 300) => {
    const normalized = String(value || '').replace(/\s+/g, ' ').trim();
    return normalized.length > max ? `${normalized.slice(0, max - 1)}…` : normalized;
  };

  const visible = (element) => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
  };

  const allImages = Array.from(document.images);
  const images = allImages.slice(0, MAX_IMAGES).map((image, index) => {
    const rect = image.getBoundingClientRect();
    const figure = image.closest('figure');
    const caption = figure?.querySelector('figcaption')?.innerText || image.parentElement?.getAttribute('aria-label') || '';
    const source = image.currentSrc || image.src || '';
    return {
      index,
      alt: oneLine(image.alt),
      title: oneLine(image.title),
      caption: oneLine(caption),
      src: source.startsWith('data:') ? '[data URL]' : safeUrl(source),
      naturalWidth: Number(image.naturalWidth || 0),
      naturalHeight: Number(image.naturalHeight || 0),
      displayWidth: Math.round(rect.width),
      displayHeight: Math.round(rect.height),
      pageX: Math.round(rect.left + window.scrollX),
      pageY: Math.round(rect.top + window.scrollY),
      inViewport: rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth,
      visible: visible(image),
      complete: !!image.complete,
    };
  });

  return {
    url: safeUrl(location.href),
    title: document.title,
    isTop: window.self === window.top,
    images,
    imageCount: allImages.length,
    truncated: allImages.length > MAX_IMAGES,
  };
}

export function selectImageByIndex(index) {
  const image = document.images[index];
  if (!image) return null;
  return {
    src: image.currentSrc || image.src || '',
    alt: String(image.alt || '').replace(/\s+/g, ' ').trim().slice(0, 500),
    naturalWidth: Number(image.naturalWidth || 0),
    naturalHeight: Number(image.naturalHeight || 0),
  };
}
