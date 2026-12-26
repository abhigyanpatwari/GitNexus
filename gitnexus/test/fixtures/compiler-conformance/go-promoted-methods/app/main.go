package app

import "example.com/conformance/promoted/models"

func Run(u *models.User, s *models.ShadowUser) {
	u.Greet()
	u.Save()
	s.Greet("hello ")
	addr := u.Primary
	_ = addr.Zip()
	var copyAddr = u.Primary
	_ = copyAddr.Zip()
}
