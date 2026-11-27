// T-472 分歧点探针：破掉的那几张，`src` 解析成了什么绝对地址。
(() => {
  const broken = Array.from(document.images).filter((img) => img.naturalWidth === 0)
  return JSON.stringify(
    broken.map((img) => ({
      attr: img.getAttribute('src'),
      resolved: img.src,
      currentSrc: img.currentSrc,
      complete: img.complete,
      alt: img.alt,
      className: String(img.className).slice(0, 60),
      parent: img.parentElement ? String(img.parentElement.className).slice(0, 60) : ''
    })),
    null,
    2
  )
})()
