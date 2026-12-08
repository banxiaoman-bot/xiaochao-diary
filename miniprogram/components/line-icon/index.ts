Component({
  properties: {
    name: { type: String, value: 'leaf' },
    tone: { type: String, value: 'green' }
  },
  data: { src: '' },
  lifetimes: {
    attached() {
      this.setData({ src: `/assets/icons/${this.properties.name}.png` });
    }
  },
  observers: {
    name(name) {
      this.setData({ src: `/assets/icons/${name}.png` });
    }
  }
});
