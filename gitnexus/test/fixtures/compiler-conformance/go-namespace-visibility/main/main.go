package main

import (
	"example.com/nsvis/api"
	shim "example.com/nsvis/api"
)

func CallLower() int { return api.target() }

func CallUpper() int { return api.Target() }

func AliasLower() int { return shim.target() }

func AliasUpper() int { return shim.Target() }

func MakeLower() { _ = api.thing{} }

func MakeUpper() { _ = api.Thing{} }

func ReadLower() int { return api.hidden }

func ReadUpper() int { return api.Shown }

func ChainLower() { api.helper().Pub() }

func ChainUpper() { api.Maker().Pub() }
