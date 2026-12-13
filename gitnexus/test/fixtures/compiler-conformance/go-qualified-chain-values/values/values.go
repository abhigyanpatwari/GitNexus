package values

import "example.com/chain/models"

func MethodValue(p *models.User) {
	f := p.Save
	f()
}

func Callback(p *models.User) {
	run(p.Save)
}

func run(f func()) {
	f()
}
