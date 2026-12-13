struct Item {}
extension Array { func marker() {} }
func optionalReceiver(_ items: [Item]?) { items.marker() }
func validReceiver(_ items: [Item]) { items.marker() }
