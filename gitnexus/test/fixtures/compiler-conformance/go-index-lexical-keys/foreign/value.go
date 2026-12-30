package foreign
type Foreign struct{}
func (Foreign) match() {}
func (Foreign) Match() {}
type ForeignKey interface{ match() }
type PrivateAlias = interface{ match() }
type PublicAlias = interface{ Match() }
