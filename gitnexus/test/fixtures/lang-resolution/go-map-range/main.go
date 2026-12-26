package maprange

import "example.com/maprange/models"

func processMap(userMap map[string]models.User) {
	for _, user := range userMap {
		user.Save()
	}
}
