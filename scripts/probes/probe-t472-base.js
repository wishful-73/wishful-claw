// T-472 现场探针：页面的相对资源基准到底指到哪、图到底有没有像素。
(() => {
  const base = document.querySelector('base[data-dsh-plugin-assets]')
  const imgs = Array.from(document.images)
  const broken = imgs.filter((img) => img.naturalWidth === 0)
  return JSON.stringify(
    {
      origin: location.origin,
      baseHref: base ? base.getAttribute('href') : null,
      baseURI: document.baseURI,
      total: imgs.length,
      broken: broken.length,
      brokenSrc: broken.slice(0, 4).map((img) => img.currentSrc || img.getAttribute('src') || ''),
      okSample: imgs
        .filter((img) => img.naturalWidth > 0)
        .slice(0, 4)
        .map((img) => ({ src: img.currentSrc || img.getAttribute('src') || '', w: img.naturalWidth }))
    },
    null,
    2
  )
})()
