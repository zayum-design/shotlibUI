export function useInstantCanvasAspect(aspectRatio: string | undefined) {
  const canvasAspectClass =
    aspectRatio === '9:16'
      ? 'aspect-[9/16]'
      : aspectRatio === '21:9'
        ? 'aspect-[21/9]'
        : 'aspect-[16/9]';

  return { canvasAspectClass };
}
