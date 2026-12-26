class User {
  save() {
    return true;
  }
}

class Decoy {
  save() {
    return false;
  }
}

exports.User = User;
exports.Decoy = Decoy;
