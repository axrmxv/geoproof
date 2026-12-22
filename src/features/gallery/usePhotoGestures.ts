import { useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import type { PhotoMetadata } from '../../types/geoproof';

interface Point { x: number; y: number }
interface View extends Point { scale: number }

const initialView: View = { x: 0, y: 0, scale: 1 };
const clamp = (n: number, limit: number) => Math.min(limit, Math.max(-limit, n));
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const midpoint = (a: Point, b: Point) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

/** Координаты в CSS-пикселях от центра области просмотра. */
function point(event: PointerEvent<HTMLDivElement>): Point {
  const box = event.currentTarget.getBoundingClientRect();
  return {
    x: event.clientX - box.left - box.width / 2,
    y: event.clientY - box.top - box.height / 2,
  };
}

function boundedView(view: View, stage: HTMLElement, photo: PhotoMetadata): View {
  const width = stage.clientWidth;
  const height = stage.clientHeight;
  // Масштабируем только видимую часть object-fit: contain, без чёрных полей.
  const fit = Math.min(width / photo.width, height / photo.height);
  return {
    scale: view.scale,
    x: clamp(view.x, Math.max(0, photo.width * fit * view.scale - width) / 2),
    y: clamp(view.y, Math.max(0, photo.height * fit * view.scale - height) / 2),
  };
}

export function usePhotoGestures(
  photo: PhotoMetadata,
  togglePanels: () => void,
  previous: () => void,
  next: () => void,
) {
  const stage = useRef<HTMLDivElement>(null);
  const [view, setView] = useState(initialView);
  const pointers = useRef(new Map<number, Point>());
  const start = useRef({ view: initialView, center: { x: 0, y: 0 }, span: 0, multi: false, moved: false });
  const tap = useRef<{ timer: number; at: Point } | null>(null);

  function cancelTap() {
    if (tap.current) window.clearTimeout(tap.current.timer);
    tap.current = null;
  }

  useLayoutEffect(() => {
    const element = stage.current;
    const contacts = pointers.current;
    setView(initialView);
    let width = element?.clientWidth;
    let height = element?.clientHeight;
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => {
      if (!element || (width === element.clientWidth && height === element.clientHeight)) return;
      width = element.clientWidth;
      height = element.clientHeight;
      setView((prev) => boundedView(prev, element, photo));
      contacts.clear();
    });
    if (element) observer?.observe(element);
    return () => {
      cancelTap();
      observer?.disconnect();
      contacts.clear();
    };
  }, [photo]);

  function update(target: View) {
    if (stage.current) setView(boundedView(target, stage.current, photo));
  }

  // Точка на снимке под серединой двух пальцев остаётся под ней и при их перемещении.
  function zoom(scale: number, from = view, anchor: Point = initialView, center = anchor) {
    scale = Math.min(5, Math.max(1, scale));
    const ratio = scale / from.scale;
    update({
      scale,
      x: center.x + (from.x - anchor.x) * ratio,
      y: center.y + (from.y - anchor.y) * ratio,
    });
  }

  function onPointerDown(event: PointerEvent<HTMLDivElement>) {
    const contacts = pointers.current;
    if (event.button !== 0 || contacts.size >= 2) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    contacts.set(event.pointerId, point(event));
    const [a, b] = contacts.values();
    if (b) cancelTap();
    start.current = {
      view,
      center: b ? midpoint(a, b) : a,
      span: b ? Math.max(distance(a, b), 1) : 0,
      multi: Boolean(b),
      moved: false,
    };
  }

  function onPointerMove(event: PointerEvent<HTMLDivElement>) {
    const contacts = pointers.current;
    if (!contacts.has(event.pointerId)) return;
    contacts.set(event.pointerId, point(event));
    const [a, b] = contacts.values();
    const origin = start.current;
    if (b) {
      zoom(origin.view.scale * distance(a, b) / origin.span, origin.view, origin.center, midpoint(a, b));
    } else {
      if (distance(a, origin.center) > 8) {
        origin.moved = true;
        cancelTap();
      }
      if (origin.view.scale > 1) zoom(origin.view.scale, origin.view, origin.center, a);
    }
  }

  function onPointerUp(event: PointerEvent<HTMLDivElement>) {
    const contacts = pointers.current;
    if (!contacts.delete(event.pointerId)) return;
    const [remaining] = contacts.values();
    if (remaining) {
      // После щипка продолжаем перемещение одним пальцем без перелистывания.
      start.current = { ...start.current, view, center: remaining };
      return;
    }
    const origin = start.current;
    if (origin.multi) return;
    const at = point(event);
    const dx = at.x - origin.center.x;
    const dy = at.y - origin.center.y;
    if (origin.view.scale === 1 && Math.abs(dx) >= 50 && Math.abs(dx) > Math.abs(dy) * 1.2) {
      cancelTap();
      if (dx > 0) previous();
      else next();
    } else if (!origin.moved && distance(at, origin.center) <= 8) {
      const doubleTap = tap.current && distance(at, tap.current.at) < 40;
      cancelTap();
      if (doubleTap) {
        zoom(view.scale > 1 ? 1 : 2, view, at);
      } else {
        tap.current = {
          timer: window.setTimeout(() => {
            tap.current = null;
            togglePanels();
          }, 280),
          at,
        };
      }
    }
  }

  function cancelGesture(event: PointerEvent<HTMLDivElement>) {
    if (pointers.current.has(event.pointerId)) {
      pointers.current.clear();
      cancelTap();
    }
  }

  return {
    stage,
    view,
    zoom,
    pan: (dx: number, dy: number) => update({ ...view, x: view.x + dx, y: view.y + dy }),
    events: {
      onPointerDown, onPointerMove, onPointerUp,
      onPointerCancel: cancelGesture,
      onLostPointerCapture: cancelGesture,
    },
  };
}
