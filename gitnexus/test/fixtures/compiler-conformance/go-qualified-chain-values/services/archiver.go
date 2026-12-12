package services

import (
	"example.com/chain/api"
	"example.com/chain/models"
)

type Archiver struct {
	User   api.User
	member models.User
}

func (a *Archiver) ArchiveMember() {
	a.member.Archive()
}

func (a *Archiver) ArchiveUser() {
	a.User.Archive()
}

func ArchiveParam(User api.User, member models.User) {
	member.Archive()
}
