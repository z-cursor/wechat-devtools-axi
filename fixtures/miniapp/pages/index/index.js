const app = getApp()

Page({
  data: {
    query: '',
    items: [
      { name: '苹果', price: '¥6' },
      { name: '香蕉', price: '¥3' },
    ],
    status: 'ready',
  },

  onInput(event) {
    this.setData({ query: event.detail.value })
  },

  onSearch() {
    const query = this.data.query || 'all'
    app.globalData.lastSearch = query
    this.setData({ status: 'loading' })
    console.log('[axi] search', query)

    wx.request({
      url: 'http://127.0.0.1:9477/api/search?q=' + encodeURIComponent(query),
      method: 'GET',
      success: (response) => {
        const items = (response.data && response.data.items) || []
        this.setData({ items, status: 'ok:' + response.statusCode })
        console.log('[axi] got', items.length, 'items')
      },
      fail: (error) => {
        this.setData({ status: 'fail' })
        console.error('[axi] request failed', error)
      },
    })
  },

  onOpen(event) {
    const name = event.currentTarget.dataset.name
    wx.navigateTo({ url: '/pages/detail/detail?name=' + encodeURIComponent(name) })
  },
})
