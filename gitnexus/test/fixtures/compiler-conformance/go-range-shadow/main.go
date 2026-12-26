package main

type User struct{}

func (User) Save() string { return "User.Save" }

type Other struct{}

func (Other) Save() string { return "Other.Save" }

func plainValue(items []User) {
	for _, item := range items {
		item.Save()
	}
}

func shadowOnly(items []User) {
	item := Other{}
	for _, item := range items {
		item.Save()
	}
	_ = item
}

func nested(rows [][]User) {
	for _, row := range rows {
		for _, cell := range row {
			cell.Save()
		}
	}
}

func nestedMap(m map[string][]User) {
	for _, list := range m {
		for _, u := range list {
			u.Save()
		}
	}
}

func shadowedByKey(items []Other) {
	item := User{}
	for item := range items {
		_ = item
	}
	item.Save()
}
