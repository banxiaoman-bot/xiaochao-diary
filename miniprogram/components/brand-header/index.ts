Component({
  data: { top: 26, height: 44 },
  lifetimes: {
    attached() {
      const { statusBarHeight = 0 } = wx.getWindowInfo();
      const menu = wx.getMenuButtonBoundingClientRect();
      const gap = menu.top - statusBarHeight;
      this.setData({
        top: statusBarHeight,
        height: menu.height > 0 && gap >= 0 ? menu.height + gap * 2 : 44
      });
    }
  }
});
