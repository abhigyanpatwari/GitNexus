package com.example

import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RestController

@RestController
@RequestMapping("/api")
data class ItemController(val id: Int) : ItemApi {
    override fun list(): Any = TODO()
}
