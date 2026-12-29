class Builder {
  step() {
    return this;
  }
  finish() {
    return 'base';
  }
}

class Fluent extends Builder {
  step() {
    return this;
  }
  finish() {
    return 'fluent';
  }
}

class Forward extends Builder {
  step() {
    return super.step();
  }
  finish() {
    return 'forward';
  }
}

class Fresh extends Builder {
  step() {
    return new Fresh();
  }
  finish() {
    return 'fresh';
  }
}

class Derived extends Fresh {
  finish() {
    return 'derived';
  }
}

class Broken extends Builder {
  step() {
    return 42;
  }
  finish() {
    return 'broken';
  }
}

function keepReceiver() {
  const builder = new Fluent();
  return builder.step().finish();
}

function delegate() {
  const builder = new Forward();
  return builder.step().finish();
}

function replaceReceiver() {
  const builder = new Derived();
  return builder.step().finish();
}

function stopChain() {
  const builder = new Broken();
  return builder.step().finish();
}

class ForwardFresh extends Fresh {
  step() {
    return super.step();
  }
  finish() {
    return 'forwarded';
  }
}

function delegateFresh() {
  const builder = new ForwardFresh();
  return builder.step().finish();
}
