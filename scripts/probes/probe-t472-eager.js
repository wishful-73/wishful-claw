// T-472 收官：把懒加载全改成 eager，逼所有封面真的去取一次。
(async () => {
  const imgs = Array.from(document.images)
  for (const img of imgs) img.setAttribute('loading', 'eager')
  await new Promise((resolve) => setTimeout(resolve, 4000))
  const broken = imgs.filter((img) => img.naturalWidth === 0)
  return JSON.stringify(
    {
      total: imgs.length,
      broken: broken.length,
      brokenSrc: broken.map((img) => img.getAttribute('src')),
      okSample: imgs
        .filter((img) => img.naturalWidth > 0)
        .slice(0, 3)
        .map((img) => ({ src: img.getAttribute('src'), w: img.naturalWidth }))
    },
    null,
    2
  )
})()
