struct Item { func append(_ item: Item) {} }
func immutableVariadic(_ repos: Array<Item>...) {
    for repos in repos { repos.append(Item()) }
}
