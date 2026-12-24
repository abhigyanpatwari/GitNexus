class CollectionBase {
  save() {
    return 'saved';
  }
}

/** @extends {CollectionBase} */
class Cards extends CollectionBase {
  shuffle() {
    return 'shuffled';
  }
  *[Symbol.iterator]() {
    yield 1;
  }
}

class Letters extends CollectionBase {}

/** @extends {CollectionBase} */
class Unrelated {
  saveCopy() {
    return this.save();
  }
}

class Alternate {
  save() {
    return 'alternate';
  }
}

/** @param {Cards | Letters} collection */
function persist(collection) {
  return collection.save();
}

/** @param {Cards | Letters} collection */
function invalid(collection) {
  return collection.shuffle();
}

function iterate() {
  const cards = new Cards();
  return cards[Symbol.iterator]();
}
