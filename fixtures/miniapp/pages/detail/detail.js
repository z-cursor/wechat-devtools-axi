Page({
  data: {
    name: '',
  },

  onLoad(query) {
    this.setData({ name: decodeURIComponent(query.name || '未知') })
    console.log('[axi] detail', this.data.name)
  },

  onBack() {
    wx.navigateBack()
  },
})
