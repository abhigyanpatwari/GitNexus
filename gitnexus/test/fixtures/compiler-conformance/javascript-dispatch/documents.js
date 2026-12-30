export class Document {
  print() {
    return 'document';
  }
}

export class Draft extends Document {}

export class Invoice extends Document {
  print() {
    return 'invoice';
  }
}

function heading() {
  return 'preview';
}

export { heading };
