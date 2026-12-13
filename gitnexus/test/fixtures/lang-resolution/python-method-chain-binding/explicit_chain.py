from app import get_user


def process_address():
    user = get_user()
    city = user.address.get_city()
    return city.save()
