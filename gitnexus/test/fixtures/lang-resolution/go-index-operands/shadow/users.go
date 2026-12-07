package shadow

type ShadowUser struct{}

func (ShadowUser) Save() {}

func SiblingType(v []ShadowUser, k string) { v[k].Save() }
func SiblingValue(v []ShadowUser)          { v[true].Save() }
func SiblingKey(v map[string]ShadowUser)   { v[0].Save() }
