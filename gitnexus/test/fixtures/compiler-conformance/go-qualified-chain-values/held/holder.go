package held

import "example.com/chain/models"

type Holder struct {
	owner *models.User
}

func (h *Holder) ArchiveHeld() {
	h.owner.Archive()
}
