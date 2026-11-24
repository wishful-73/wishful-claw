// T-472 收官确认：破掉的那几张是「没加载」还是「加载失败」。
(() => {
  const broken = Array.from(document.images).filter((img) => img.naturalWidth === 0)
  return JSON.stringify(
    {
      viewport: { w: innerWidth, h: innerHeight, scrollY },
      broken: broken.map((img) => {
        const box = img.getBoundingClientRect()
        return {
          src: img.getAttribute('src'),
          loading: img.getAttribute('loading'),
          complete: img.complete,
          inViewport: box.top < innerHeight && box.bottom > 0 && box.left < innerWidth && box.right > 0,
          top: Math.round(box.top),
          height: Math.round(box.height)
        }
      })
    },
    null,
    2
  )
})()
