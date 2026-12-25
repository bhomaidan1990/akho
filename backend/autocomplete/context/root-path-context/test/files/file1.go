package main

import (
	"backend/autocomplete/context/root-path-context/test/files/models"
)

func getAddress(user *models.User) *models.Address {
	return user.Address
}