export const service = {
  label() {
    return 'service';
  },
  describeLabel() {
    const service = { label: 'local' };
    return [this.label(), service.label];
  },
};
