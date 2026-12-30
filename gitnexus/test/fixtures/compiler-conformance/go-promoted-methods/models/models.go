package models

type Base struct {
	ID string
}

func (b *Base) Greet() string {
	return "hi " + b.ID
}

type Address struct {
	City string
}

func (a *Address) Zip() string {
	return "00000"
}

type User struct {
	Base
	Primary Address
}

func (u *User) Save() bool {
	return true
}

type ShadowUser struct {
	Base
}

func (s *ShadowUser) Greet(prefix string) string {
	return prefix + s.ID
}
